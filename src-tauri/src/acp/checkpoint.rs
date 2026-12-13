//! Local Git turn-level read-only checkpoints and safe file/turn revert (R5).
//!
//! Before each turn submits `session/prompt`, a local Git session captures a
//! lightweight tree object using a disposable `GIT_INDEX_FILE` (`git read-tree`,
//! `git add -A`, `git write-tree`). The user's real `.git/index`, `HEAD`,
//! branches and `stash` stack are never touched.
//!
//! Reverting restores blobs via `git cat-file blob` + `safe_fs::write_bytes_atomic`
//! and deletes post-checkpoint files via `safe_fs::remove_file_safe`, never
//! crossing outside the session directory or into Cliora's protected data
//! directories, and flags manual/external edits before overwriting.
//!
//! Hunk review (ADR-1) diffs the checkpoint's pre-turn blob against the file
//! on disk ("net diff") and reverts one hunk by splicing the base lines back
//! over the current ones, only while the disk still hashes to what the review
//! showed. Every revert keeps one undo record per session (ADR-2): the
//! pre-revert bytes of each touched path and the hash it had right after the
//! revert, so an undo never overwrites a later edit.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::services::TargetKind;
use super::worktree_diff::{local_git_root, plain_relative};
use super::{guard, timeline, Session};
use crate::git_status;
use crate::safe_fs::{self, Expect, Resolved};

/// Maximum number of per-turn checkpoints retained in memory per session.
pub const MAX_CHECKPOINTS: usize = 40;
/// Maximum blob size restored during a revert (32 MiB).
const MAX_RESTORE_BLOB_BYTES: usize = 32 * 1024 * 1024;
/// Maximum paths summarized per checkpoint item in the list view.
const MAX_SUMMARY_PATHS: usize = 200;
/// Maximum prompt preview characters stored on a checkpoint summary.
const MAX_PROMPT_PREVIEW_CHARS: usize = 120;
/// Largest file a hunk review reads on either side (512 KiB, like the worktree diff).
const MAX_REVIEW_BYTES: u64 = 512 * 1024;
/// Total pre-revert bytes one undo record may hold (32 MiB); beyond it the
/// revert still runs but offers no undo.
const MAX_UNDO_BYTES: usize = 32 * 1024 * 1024;
/// `baseRef` / `currentHash` of a file that does not exist on that side.
pub const ABSENT: &str = "absent";
/// The fixed refusal for a revert while a turn is active; the command layer
/// maps exactly this text to the stable `acp_turn_busy` code.
pub const TURN_BUSY_MESSAGE: &str = "当前轮次仍在运行，请等待其结束后再回退或撤销";

/// Summary of one recorded pre-turn checkpoint in a local Git session.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpCheckpointSummary {
    pub turn_id: String,
    pub prompt_preview: String,
    pub created_at_ms: u64,
    pub changed_files: usize,
    pub paths: Vec<String>,
}

/// Availability and list of checkpoints for one ACP session.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpCheckpointList {
    pub available: bool,
    /// Stable reason when unavailable: not_git_repo, ssh_unsupported,
    /// endpoint_unsupported or git_missing.
    pub reason: Option<&'static str>,
    pub items: Vec<AcpCheckpointSummary>,
}

/// One file action planned by reverting to a checkpoint.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRevertFilePlan {
    pub path: String,
    /// "restore" or "delete".
    pub action: &'static str,
    pub external_modified: bool,
}

/// Preview shown before confirming a single-file or full-turn revert.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRevertPreview {
    pub turn_id: String,
    pub path: Option<String>,
    pub files: Vec<AcpRevertFilePlan>,
    pub has_external_conflicts: bool,
}

/// Outcome of executing a checkpoint revert.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRevertResult {
    pub turn_id: String,
    pub restored: Vec<String>,
    pub deleted: Vec<String>,
    /// The undo record this revert left, absent when nothing changed or the
    /// pre-revert content exceeded the undo budget.
    pub undo_id: Option<String>,
}

/// The checkpoint-net diff of one file: the pre-turn blob of the scope's
/// checkpoint against the file on disk now (ADR-1).
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpReviewFileDiff {
    pub available: bool,
    /// Stable reason when unavailable: ssh_unsupported, endpoint_unsupported,
    /// not_git_repo, git_missing, no_checkpoint, unsupported_scope, outside,
    /// symlink, unsupported_path, too_large, binary, not_utf8, not_found or read_failed.
    pub reason: Option<&'static str>,
    /// Repository-relative path the review and a later hunk revert address.
    pub path: String,
    /// Content before the turn; null when the file did not exist then.
    pub base_text: Option<String>,
    /// Content on disk; null when the file does not exist now.
    pub current_text: Option<String>,
    /// Blob id of the base, or `absent`.
    pub base_ref: String,
    /// SHA-256 of the bytes on disk, or `absent`.
    pub current_hash: String,
}

/// One hunk of a net diff in the line numbering of `splitLines` (a final
/// newline does not start another line). `old*` address the base, `new*` the
/// current file; a pure insertion or deletion has a zero count and its start
/// is the line the run sits before.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpHunkRange {
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
}

/// Outcome of reverting one hunk.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpHunkRevertResult {
    /// reverted, conflict, turn_busy or unavailable.
    pub status: &'static str,
    /// For conflict: base_changed, file_changed or hunk_mismatch; for
    /// unavailable: the review reason.
    pub reason: Option<&'static str>,
    pub path: String,
    pub undo_id: Option<String>,
}

/// Outcome of undoing the latest revert.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpUndoResult {
    /// restored, changed_since_revert, expired, turn_busy or unavailable.
    pub status: &'static str,
    pub reason: Option<&'static str>,
    /// Paths written back; for changed_since_revert the paths edited since.
    pub paths: Vec<String>,
}

#[derive(Clone, Debug)]
struct TurnCheckpoint {
    turn_id: String,
    prompt_preview: String,
    created_at_ms: u64,
    #[allow(dead_code)]
    tree_oid: String,
    /// Regular-file blobs inside `session_dir` before this turn ran (`repo_rel -> blob_oid`).
    before_blobs: BTreeMap<String, String>,
    /// Files modified by this turn (populated when the turn finishes).
    turn_changed_paths: Vec<String>,
    /// Files externally changed between the previous turn end and this turn start.
    external_before_turn: HashSet<String>,
}

/// One path an undo writes back.
#[derive(Clone, Debug)]
struct UndoFile {
    /// Repository-relative path.
    path: String,
    /// Bytes before the revert; `None` when the revert created the file.
    before: Option<Vec<u8>>,
    /// SHA-256 right after the revert; `None` when the revert deleted it.
    after_hash: Option<String>,
}

#[derive(Clone, Debug)]
struct UndoRecord {
    id: String,
    files: Vec<UndoFile>,
}

#[derive(Default)]
pub(crate) struct CheckpointStore {
    entries: VecDeque<TurnCheckpoint>,
    /// Latest known workspace blob state recorded at the end of the most recent
    /// finished turn (or right after a revert).
    known_after: Option<BTreeMap<String, String>>,
    /// The latest revert's undo record; a newer revert replaces it.
    undo: Option<UndoRecord>,
    undo_seq: u64,
}

/// What a hunk review read: where the file is and both sides' bytes.
struct LoadedReview {
    root: PathBuf,
    canonical_dir: PathBuf,
    repo_rel: String,
    abs: PathBuf,
    base_oid: Option<String>,
    base: Option<Vec<u8>>,
    current: Option<Vec<u8>>,
}

fn content_hash(bytes: &[u8]) -> String {
    crate::hex_lower(&Sha256::digest(bytes))
}

fn hash_or_absent(bytes: Option<&[u8]>) -> String {
    bytes.map(content_hash).unwrap_or_else(|| ABSENT.to_owned())
}

fn review_unavailable(path: &str, reason: &'static str) -> AcpReviewFileDiff {
    AcpReviewFileDiff {
        available: false,
        reason: Some(reason),
        path: path.to_owned(),
        base_text: None,
        current_text: None,
        base_ref: String::new(),
        current_hash: String::new(),
    }
}

/// Replace the `new` lines of `hunk` in `current` with the `old` lines of
/// `base`, keeping every line terminator byte for byte (`split_inclusive`
/// counts lines exactly like the view's `splitLines`). Only the last line of a
/// text can lack a terminator; when another line follows it in the result, it
/// gets the file's own line ending so the two lines are never merged. When the
/// hunk reaches the end of both files, the result ends with a newline exactly
/// when the base does, so reverting the last hunk also restores a missing
/// final newline. `None` when the hunk does not fit the two texts.
pub(crate) fn splice_hunk(base: &[u8], current: &[u8], hunk: AcpHunkRange) -> Option<Vec<u8>> {
    if hunk.old_start == 0 || hunk.new_start == 0 || (hunk.old_count == 0 && hunk.new_count == 0) {
        return None;
    }
    let base_lines: Vec<&[u8]> = base.split_inclusive(|byte| *byte == b'\n').collect();
    let current_lines: Vec<&[u8]> = current.split_inclusive(|byte| *byte == b'\n').collect();
    let old_from = hunk.old_start - 1;
    let old_to = old_from.checked_add(hunk.old_count)?;
    let new_from = hunk.new_start - 1;
    let new_to = new_from.checked_add(hunk.new_count)?;
    if old_to > base_lines.len() || new_to > current_lines.len() {
        return None;
    }
    let terminator = line_terminator(current, base);
    let mut out = Vec::with_capacity(current.len() + base.len() + terminator.len());
    for line in current_lines[..new_from].iter().chain(&base_lines[old_from..old_to]).chain(&current_lines[new_to..]) {
        if out.last().is_some_and(|byte| *byte != b'\n') {
            out.extend_from_slice(terminator);
        }
        out.extend_from_slice(line);
    }
    if old_to == base_lines.len() && new_to == current_lines.len() && !base.is_empty() && !out.is_empty() {
        let base_newline = base.last() == Some(&b'\n');
        let out_newline = out.last() == Some(&b'\n');
        if base_newline && !out_newline {
            out.push(b'\n');
        } else if !base_newline && out_newline {
            out.pop();
        }
    }
    Some(out)
}

/// The line ending a text uses: that of its first terminated line, looking at
/// `current` before `base`, and LF when neither has one.
fn line_terminator<'a>(current: &[u8], base: &[u8]) -> &'a [u8] {
    for text in [current, base] {
        if let Some(index) = text.iter().position(|byte| *byte == b'\n') {
            return if index > 0 && text[index - 1] == b'\r' { b"\r\n" } else { b"\n" };
        }
    }
    b"\n"
}

/// A checkpoint blob is stored the way Git keeps it, which for a repository
/// that normalizes line endings is LF while the checked-out file uses CRLF.
/// When the file on disk ends every line with CRLF and the base has no CR at
/// all, the base is read in the file's own convention, so the net diff shows
/// the real edits instead of every line, and a reverted hunk keeps the file's
/// line endings.
fn align_line_endings(base: Vec<u8>, current: Option<&[u8]>) -> Vec<u8> {
    let Some(current) = current else {
        return base;
    };
    if base.contains(&b'\r') || !base.contains(&b'\n') {
        return base;
    }
    let mut newlines = 0usize;
    for (index, byte) in current.iter().enumerate() {
        if *byte == b'\n' {
            if index == 0 || current[index - 1] != b'\r' {
                return base;
            }
            newlines += 1;
        }
    }
    if newlines == 0 {
        return base;
    }
    let mut out = Vec::with_capacity(base.len() + base.len() / 16);
    for byte in base {
        if byte == b'\n' {
            out.push(b'\r');
        }
        out.push(byte);
    }
    out
}

/// How a relative path given to a review or a hunk revert is read.
#[derive(Clone, Copy)]
enum RelativeTo {
    /// The path a tool reported: relative to the session directory, where the
    /// agent works.
    Session,
    /// The path a review returned: relative to the Git root, like every path
    /// the checkpoints keep.
    Repo,
}

/// Resolve `raw` (absolute, or relative as `relative` says) to a path inside
/// both the session directory and the Git root, returning its
/// repository-relative form and absolute location.
fn locate_review_path(
    root: &Path,
    directory: &Path,
    canonical_dir: &Path,
    prefix: &str,
    raw: &str,
    relative: RelativeTo,
) -> Result<(String, PathBuf), &'static str> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("outside");
    }
    // Join with the session directory or Git root as given: a canonical form
    // may be a verbatim path, which the safe file primitives refuse by design.
    let candidate = Path::new(raw);
    let candidate = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        match relative {
            RelativeTo::Session => directory.join(candidate),
            RelativeTo::Repo => root.join(candidate),
        }
    };
    if std::fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err("symlink");
    }
    let resolved = match safe_fs::resolve_target(canonical_dir, &candidate, Expect::FileOrNew) {
        Ok(Resolved::Inside(resolved)) => resolved,
        Ok(Resolved::Outside(_)) => return Err("outside"),
        Err(_) => return Err("unsupported_path"),
    };
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let rel = resolved.strip_prefix(&canonical_root).map_err(|_| "outside")?;
    let normalized = rel.to_string_lossy().replace('\\', "/");
    if !within_session_prefix(&normalized, prefix) {
        return Err("outside");
    }
    let abs = root.join(&normalized);
    if safe_fs::is_protected(&abs, &safe_fs::protected_roots()) {
        return Err("outside");
    }
    Ok((normalized, abs))
}

/// Both containment checks a write needs: inside the session directory and
/// inside the Git root, never one of Cliora's protected directories.
fn check_writable(root: &Path, canonical_dir: &Path, repo_rel: &str) -> Result<PathBuf, String> {
    if !plain_relative(repo_rel) {
        return Err(format!("路径非法，已中止：{repo_rel}"));
    }
    let abs = root.join(repo_rel);
    if safe_fs::is_protected(&abs, &safe_fs::protected_roots()) {
        return Err(safe_fs::PROTECTED_MESSAGE.into());
    }
    match safe_fs::resolve_target(canonical_dir, &abs, Expect::FileOrNew)? {
        Resolved::Inside(_) => {}
        Resolved::Outside(_) => return Err(format!("路径超出当前会话目录，已中止：{repo_rel}")),
    }
    match safe_fs::resolve_target(root, &abs, Expect::FileOrNew)? {
        Resolved::Inside(_) => {}
        Resolved::Outside(_) => return Err(format!("路径超出 Git 仓库目录，已中止：{repo_rel}")),
    }
    Ok(abs)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn git_cmd(cwd: &Path, args: &[&str], index_file: Option<&Path>) -> Result<(bool, Vec<u8>), &'static str> {
    let git = git_status::find_git().ok_or("git_missing")?;
    let mut cmd = crate::background_process::command(git);
    cmd.arg("-C")
        .arg(git_status::git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(index) = index_file {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let output = cmd.output().map_err(|_| "git_missing")?;
    Ok((output.status.success(), output.stdout))
}

fn git_cat_blob(root: &Path, oid: &str) -> Result<Vec<u8>, String> {
    if !git_status::is_oid(oid) {
        return Err("无效的 Git 对象编号".into());
    }
    let git = git_status::find_git().ok_or("当前环境未找到 Git")?;
    let mut child = crate::background_process::command(git)
        .arg("-C")
        .arg(git_status::git_directory(root))
        .args(["cat-file", "blob", oid])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("无法启动 Git：{error}"))?;
    let mut bytes = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = [0u8; 8192];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(read) => {
                    if bytes.len() + read > MAX_RESTORE_BLOB_BYTES {
                        crate::background_process::terminate(&mut child);
                        return Err("快照文件超过 32 MiB 恢复上限".into());
                    }
                    bytes.extend_from_slice(&buf[..read]);
                }
                Err(error) => {
                    crate::background_process::terminate(&mut child);
                    return Err(format!("读取快照内容失败：{error}"));
                }
            }
        }
    }
    let status = child.wait().map_err(|error| format!("等待 Git 失败：{error}"))?;
    if !status.success() {
        return Err("无法从 Git 对象库读取快照内容".into());
    }
    Ok(bytes)
}

/// Prefix of `session_dir` relative to `git_root` (e.g. `""` or `"packages/app/"`).
fn session_prefix(git_root: &Path, session_dir: &Path) -> Option<String> {
    let root = std::fs::canonicalize(git_root).unwrap_or_else(|_| git_root.to_path_buf());
    let dir = std::fs::canonicalize(session_dir).unwrap_or_else(|_| session_dir.to_path_buf());
    let rel = dir.strip_prefix(&root).ok()?;
    let text = rel.to_string_lossy().replace('\\', "/");
    let trimmed = text.trim_matches('/');
    if trimmed.is_empty() {
        Some(String::new())
    } else {
        Some(format!("{trimmed}/"))
    }
}

fn within_session_prefix(repo_rel: &str, prefix: &str) -> bool {
    plain_relative(repo_rel) && (prefix.is_empty() || repo_rel.starts_with(prefix))
}

/// Parse `git ls-tree -r -z <tree_ish>` into `repo_rel -> blob_oid` for regular
/// files (`100644` / `100755`) inside `prefix`. Symlinks (`120000`) and
/// submodules (`160000`) are skipped so revert never touches them.
fn ls_tree_blobs(root: &Path, tree_ish: &str, prefix: &str) -> Result<BTreeMap<String, String>, &'static str> {
    let (ok, bytes) = git_cmd(root, &["ls-tree", "-r", "-z", tree_ish], None)?;
    if !ok {
        return Ok(BTreeMap::new());
    }
    let mut blobs = BTreeMap::new();
    for entry in bytes.split(|byte| *byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let Ok(text) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((meta, path)) = text.split_once('\t') else {
            continue;
        };
        let mut parts = meta.split(' ');
        let mode = parts.next().unwrap_or_default();
        let kind = parts.next().unwrap_or_default();
        let oid = parts.next().unwrap_or_default();
        if kind != "blob" || (mode != "100644" && mode != "100755") || !git_status::is_oid(oid) {
            continue;
        }
        let normalized = path.replace('\\', "/");
        if within_session_prefix(&normalized, prefix) {
            blobs.insert(normalized, oid.to_owned());
        }
    }
    Ok(blobs)
}

/// Read-only snapshot of current regular-file blobs inside `prefix` without
/// writing any objects or touching `.git/index`: starts from `HEAD` tree and
/// overlays `git status --porcelain=v2 -z --untracked-files=all` + `hash-object`.
fn current_worktree_blobs(root: &Path, prefix: &str) -> Result<BTreeMap<String, String>, &'static str> {
    let mut blobs = ls_tree_blobs(root, "HEAD", prefix)?;
    let (ok, status_bytes) = git_cmd(
        root,
        &["status", "--porcelain=v2", "-z", "--no-ahead-behind", "--untracked-files=all"],
        None,
    )?;
    if !ok {
        return Err("read_failed");
    }
    let tokens: Vec<&[u8]> = status_bytes.split(|byte| *byte == 0).collect();
    let mut dirty_paths = Vec::new();
    let mut index = 0usize;
    while index < tokens.len() {
        let token = tokens[index];
        if token.is_empty() {
            index += 1;
            continue;
        }
        let Ok(entry) = std::str::from_utf8(token) else {
            index += 1;
            continue;
        };
        if entry.starts_with("# ") || entry.starts_with("! ") {
            index += 1;
            continue;
        }
        if entry.starts_with("1 ") {
            let mut fields = entry.splitn(9, ' ');
            let path = fields.nth(8).unwrap_or_default().replace('\\', "/");
            if within_session_prefix(&path, prefix) {
                dirty_paths.push(path);
            }
            index += 1;
        } else if entry.starts_with("2 ") {
            let mut fields = entry.splitn(10, ' ');
            let path = fields.nth(9).unwrap_or_default().replace('\\', "/");
            if within_session_prefix(&path, prefix) {
                dirty_paths.push(path);
            }
            if let Some(orig) = tokens.get(index + 1).and_then(|raw| std::str::from_utf8(raw).ok()) {
                let orig = orig.replace('\\', "/");
                if within_session_prefix(&orig, prefix) {
                    dirty_paths.push(orig);
                }
            }
            index += 2;
        } else if entry.starts_with("u ") {
            let mut fields = entry.splitn(11, ' ');
            let path = fields.nth(10).unwrap_or_default().replace('\\', "/");
            if within_session_prefix(&path, prefix) {
                dirty_paths.push(path);
            }
            index += 1;
        } else if let Some(path) = entry.strip_prefix("? ") {
            let path = path.replace('\\', "/");
            if within_session_prefix(&path, prefix) {
                dirty_paths.push(path);
            }
            index += 1;
        } else {
            index += 1;
        }
    }

    dirty_paths.sort();
    dirty_paths.dedup();
    let mut existing = Vec::new();
    for path in dirty_paths {
        let abs = root.join(&path);
        match std::fs::symlink_metadata(&abs) {
            Ok(meta) if meta.file_type().is_file() && !meta.file_type().is_symlink() => {
                existing.push(path);
            }
            _ => {
                blobs.remove(&path);
            }
        }
    }
    if !existing.is_empty() {
        let hashes = git_status::hash_paths(root, &existing)?;
        for (path, oid) in existing.into_iter().zip(hashes) {
            blobs.insert(path, oid);
        }
    }
    Ok(blobs)
}

/// Capture an immutable tree snapshot of `root` using a temporary `GIT_INDEX_FILE`.
/// Never modifies the real `.git/index`, `HEAD`, branches or `stash`.
fn capture_tree_snapshot(root: &Path, prefix: &str) -> Result<(String, BTreeMap<String, String>), &'static str> {
    let temp = tempfile::tempdir().map_err(|_| "read_failed")?;
    let temp_index = temp.path().join("index");

    let has_head = git_cmd(root, &["rev-parse", "--verify", "HEAD"], None)
        .map(|(ok, _)| ok)
        .unwrap_or(false);
    if has_head {
        let (ok, _) = git_cmd(root, &["read-tree", "HEAD"], Some(&temp_index))?;
        if !ok {
            return Err("read_failed");
        }
    }
    let (ok, _) = git_cmd(root, &["add", "-A", "--", "."], Some(&temp_index))?;
    if !ok {
        return Err("read_failed");
    }
    let (ok, stdout) = git_cmd(root, &["write-tree"], Some(&temp_index))?;
    if !ok {
        return Err("read_failed");
    }
    let tree_oid = String::from_utf8_lossy(&stdout).trim().to_owned();
    if !git_status::is_oid(&tree_oid) {
        return Err("read_failed");
    }
    let blobs = ls_tree_blobs(root, &tree_oid, prefix)?;
    Ok((tree_oid, blobs))
}

fn diff_blobs(before: &BTreeMap<String, String>, after: &BTreeMap<String, String>) -> Vec<String> {
    let mut changed = Vec::new();
    for (path, oid) in before {
        if after.get(path) != Some(oid) {
            changed.push(path.clone());
        }
    }
    for path in after.keys() {
        if !before.contains_key(path) {
            changed.push(path.clone());
        }
    }
    changed.sort();
    changed
}

impl CheckpointStore {
    pub(crate) fn capture_before_turn(&mut self, directory: &Path, turn_id: &str, prompt_text: &str) {
        let Ok(root) = local_git_root(directory) else {
            return;
        };
        let Some(prefix) = session_prefix(&root, directory) else {
            return;
        };
        let Ok((tree_oid, before_blobs)) = capture_tree_snapshot(&root, &prefix) else {
            return;
        };
        let external_before_turn: HashSet<String> = match &self.known_after {
            Some(previous_after) => diff_blobs(previous_after, &before_blobs).into_iter().collect(),
            None => HashSet::new(),
        };
        let preview_raw = prompt_text.lines().next().unwrap_or_default().trim();
        let (prompt_preview, _) = timeline::cap(preview_raw, MAX_PROMPT_PREVIEW_CHARS);
        self.entries.push_back(TurnCheckpoint {
            turn_id: turn_id.to_owned(),
            prompt_preview,
            created_at_ms: now_ms(),
            tree_oid,
            before_blobs,
            turn_changed_paths: Vec::new(),
            external_before_turn,
        });
        while self.entries.len() > MAX_CHECKPOINTS {
            self.entries.pop_front();
        }
    }

    pub(crate) fn record_after_turn(&mut self, directory: &Path, turn_id: &str) {
        let Ok(root) = local_git_root(directory) else {
            return;
        };
        let Some(prefix) = session_prefix(&root, directory) else {
            return;
        };
        let Ok(after_blobs) = current_worktree_blobs(&root, &prefix) else {
            return;
        };
        if let Some(entry) = self.entries.iter_mut().rev().find(|item| item.turn_id == turn_id) {
            let mut changed = diff_blobs(&entry.before_blobs, &after_blobs);
            changed.truncate(MAX_SUMMARY_PATHS);
            entry.turn_changed_paths = changed;
        }
        self.known_after = Some(after_blobs);
    }

    pub(crate) fn list_local(&self, directory: &Path) -> AcpCheckpointList {
        let root = match local_git_root(directory) {
            Ok(root) => root,
            Err(reason) => {
                return AcpCheckpointList {
                    available: false,
                    reason: Some(reason),
                    items: Vec::new(),
                };
            }
        };
        let Some(prefix) = session_prefix(&root, directory) else {
            return AcpCheckpointList {
                available: false,
                reason: Some("not_git_repo"),
                items: Vec::new(),
            };
        };
        let current = current_worktree_blobs(&root, &prefix).ok();
        let items = self
            .entries
            .iter()
            .map(|entry| {
                let paths = if !entry.turn_changed_paths.is_empty() {
                    entry.turn_changed_paths.clone()
                } else if let Some(now) = &current {
                    let mut diff = diff_blobs(&entry.before_blobs, now);
                    diff.truncate(MAX_SUMMARY_PATHS);
                    diff
                } else {
                    Vec::new()
                };
                AcpCheckpointSummary {
                    turn_id: entry.turn_id.clone(),
                    prompt_preview: entry.prompt_preview.clone(),
                    created_at_ms: entry.created_at_ms,
                    changed_files: paths.len(),
                    paths,
                }
            })
            .collect();
        AcpCheckpointList { available: true, reason: None, items }
    }

    fn plan_revert(
        &self,
        directory: &Path,
        turn_id: &str,
        single_path: Option<&str>,
    ) -> Result<(PathBuf, PathBuf, AcpRevertPreview, HashMap<String, String>), String> {
        let root = local_git_root(directory).map_err(|reason| match reason {
            "git_missing" => "当前环境未找到 Git，无法回退快照".to_string(),
            _ => "当前会话目录不是 Git 仓库，Checkpoint 不可用".to_string(),
        })?;
        let canonical_dir = safe_fs::canonical_root(directory)?;
        let prefix = session_prefix(&root, &canonical_dir).ok_or("会话目录不在 Git 仓库范围内")?;

        let target_index = self
            .entries
            .iter()
            .position(|entry| entry.turn_id == turn_id)
            .ok_or_else(|| format!("未找到轮次 {turn_id} 的 Checkpoint 快照"))?;
        let target = &self.entries[target_index];

        let filter_path = match single_path.map(str::trim).filter(|p| !p.is_empty()) {
            Some(raw) => {
                let candidate = Path::new(raw);
                let normalized = if candidate.is_absolute() {
                    if let Ok(meta) = std::fs::symlink_metadata(candidate) {
                        if meta.file_type().is_symlink() {
                            return Err("目标文件为符号链接，已拒绝".into());
                        }
                    }
                    let resolved_abs = match safe_fs::resolve_target(&canonical_dir, candidate, Expect::FileOrNew)? {
                        Resolved::Inside(resolved_abs) => resolved_abs,
                        Resolved::Outside(_) => return Err("目标文件超出当前会话目录，已拒绝".into()),
                    };
                    let canonical_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
                    let rel = resolved_abs
                        .strip_prefix(&canonical_root)
                        .map_err(|_| "目标文件不在 Git 仓库范围内，已拒绝".to_string())?;
                    let normalized = rel.to_string_lossy().replace('\\', "/");
                    if !within_session_prefix(&normalized, &prefix) {
                        return Err("目标文件超出当前会话目录或路径非法，已拒绝".into());
                    }
                    normalized
                } else {
                    let normalized = raw.replace('\\', "/");
                    if !within_session_prefix(&normalized, &prefix) {
                        return Err("目标文件超出当前会话目录或路径非法，已拒绝".into());
                    }
                    // Also verify against safe_fs right away.
                    let abs = root.join(&normalized);
                    match safe_fs::resolve_target(&canonical_dir, &abs, Expect::FileOrNew)? {
                        Resolved::Inside(_) => {}
                        Resolved::Outside(_) => return Err("目标文件超出当前会话目录，已拒绝".into()),
                    }
                    normalized
                };
                Some(normalized)
            }
            None => None,
        };

        let current = current_worktree_blobs(&root, &prefix).map_err(|_| "无法读取当前工作区状态".to_string())?;
        // Collect files externally touched between any subsequent turns since `target_index`.
        let mut external_between: HashSet<&str> = HashSet::new();
        for later in self.entries.iter().skip(target_index + 1) {
            for path in &later.external_before_turn {
                external_between.insert(path.as_str());
            }
        }

        let mut files = Vec::new();
        let mut restore_oids = HashMap::new();
        let consider = |candidate: &str| filter_path.as_deref().is_none_or(|only| only == candidate);

        for (path, old_oid) in &target.before_blobs {
            if !consider(path) {
                continue;
            }
            if current.get(path) != Some(old_oid) {
                let modified_since_turn = self
                    .known_after
                    .as_ref()
                    .is_some_and(|known| current.get(path) != known.get(path));
                let external_modified = modified_since_turn || external_between.contains(path.as_str());
                files.push(AcpRevertFilePlan {
                    path: path.clone(),
                    action: "restore",
                    external_modified,
                });
                restore_oids.insert(path.clone(), old_oid.clone());
            }
        }
        for path in current.keys() {
            if !consider(path) {
                continue;
            }
            if !target.before_blobs.contains_key(path) {
                let modified_since_turn = self
                    .known_after
                    .as_ref()
                    .is_some_and(|known| current.get(path) != known.get(path));
                let external_modified = modified_since_turn || external_between.contains(path.as_str());
                files.push(AcpRevertFilePlan {
                    path: path.clone(),
                    action: "delete",
                    external_modified,
                });
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let has_external_conflicts = files.iter().any(|item| item.external_modified);
        let preview = AcpRevertPreview {
            turn_id: turn_id.to_owned(),
            path: filter_path,
            files,
            has_external_conflicts,
        };
        Ok((root, canonical_dir, preview, restore_oids))
    }

    pub(crate) fn preview_local(
        &self,
        directory: &Path,
        turn_id: &str,
        path: Option<&str>,
    ) -> Result<AcpRevertPreview, String> {
        let (_, _, preview, _) = self.plan_revert(directory, turn_id, path)?;
        Ok(preview)
    }

    pub(crate) fn revert_local(
        &mut self,
        directory: &Path,
        turn_id: &str,
        path: Option<&str>,
    ) -> Result<AcpRevertResult, String> {
        let (root, canonical_dir, preview, restore_oids) = self.plan_revert(directory, turn_id, path)?;

        // Validate every path and keep its pre-revert bytes for the undo record
        // before anything is written, so a refusal never leaves a half revert.
        let mut undo_files = Vec::new();
        let mut undo_bytes = 0usize;
        let mut undo_possible = true;
        let mut targets = Vec::new();
        for item in &preview.files {
            let abs = check_writable(&root, &canonical_dir, &item.path)?;
            if undo_possible {
                match safe_fs::read_regular_bytes(&abs, MAX_UNDO_BYTES as u64) {
                    Ok(before) => {
                        undo_bytes += before.as_ref().map_or(0, Vec::len);
                        if undo_bytes > MAX_UNDO_BYTES {
                            undo_possible = false;
                            undo_files.clear();
                        } else {
                            undo_files.push(UndoFile { path: item.path.clone(), before, after_hash: None });
                        }
                    }
                    Err(_) => {
                        undo_possible = false;
                        undo_files.clear();
                    }
                }
            }
            targets.push(abs);
        }

        let mut restored = Vec::new();
        let mut deleted = Vec::new();
        let mut after_hashes: HashMap<String, Option<String>> = HashMap::new();
        for (item, abs) in preview.files.iter().zip(&targets) {
            match item.action {
                "restore" => {
                    let oid = restore_oids
                        .get(&item.path)
                        .ok_or_else(|| format!("缺少文件快照对象：{}", item.path))?;
                    let bytes = git_cat_blob(&root, oid)?;
                    safe_fs::write_bytes_atomic(abs, &bytes)?;
                    after_hashes.insert(item.path.clone(), Some(content_hash(&bytes)));
                    restored.push(item.path.clone());
                }
                "delete" => {
                    safe_fs::remove_file_safe(abs)?;
                    after_hashes.insert(item.path.clone(), None);
                    deleted.push(item.path.clone());
                }
                _ => {}
            }
        }

        // Selectively update only the paths actually restored or deleted so
        // manual/external edits on other files keep their conflict warnings.
        if let Some(known) = self.known_after.as_mut() {
            for path in &restored {
                if let Some(oid) = restore_oids.get(path) {
                    known.insert(path.clone(), oid.clone());
                }
            }
            for path in &deleted {
                known.remove(path);
            }
        }

        let undo_id = if restored.is_empty() && deleted.is_empty() {
            None
        } else if undo_possible {
            let files = undo_files
                .into_iter()
                .filter_map(|mut file| {
                    let after = after_hashes.get(&file.path)?.clone();
                    file.after_hash = after;
                    Some(file)
                })
                .collect();
            Some(self.store_undo(files))
        } else {
            self.undo = None;
            None
        };

        Ok(AcpRevertResult {
            turn_id: turn_id.to_owned(),
            restored,
            deleted,
            undo_id,
        })
    }

    fn store_undo(&mut self, files: Vec<UndoFile>) -> String {
        self.undo_seq += 1;
        let id = format!("undo-{}-{}", self.undo_seq, now_ms());
        self.undo = Some(UndoRecord { id: id.clone(), files });
        id
    }

    /// Read both sides of one file's net diff for `scope` (`turn`: the latest
    /// checkpoint, `all`: the earliest one still kept).
    fn load_review(
        &self,
        directory: &Path,
        scope: &str,
        raw_path: &str,
        relative: RelativeTo,
    ) -> Result<LoadedReview, &'static str> {
        let root = local_git_root(directory)?;
        let canonical_dir = safe_fs::canonical_root(directory).map_err(|_| "not_git_repo")?;
        let prefix = session_prefix(&root, &canonical_dir).ok_or("not_git_repo")?;
        let checkpoint = match scope {
            "turn" => self.entries.back(),
            "all" => self.entries.front(),
            _ => return Err("unsupported_scope"),
        }
        .ok_or("no_checkpoint")?;
        let (repo_rel, abs) = locate_review_path(&root, directory, &canonical_dir, &prefix, raw_path, relative)?;
        let base_oid = checkpoint.before_blobs.get(&repo_rel).cloned();
        let base = match &base_oid {
            Some(oid) => {
                let bytes = git_cat_blob(&root, oid).map_err(|_| "read_failed")?;
                if bytes.len() as u64 > MAX_REVIEW_BYTES {
                    return Err("too_large");
                }
                Some(bytes)
            }
            None => None,
        };
        let current = safe_fs::read_regular_bytes(&abs, MAX_REVIEW_BYTES).map_err(|refusal| match refusal {
            safe_fs::ReadRefusal::Symlink => "symlink",
            safe_fs::ReadRefusal::NotFile => "unsupported_path",
            safe_fs::ReadRefusal::TooLarge => "too_large",
            safe_fs::ReadRefusal::Failed => "read_failed",
        })?;
        if base.is_none() && current.is_none() {
            return Err("not_found");
        }
        let base = base.map(|bytes| align_line_endings(bytes, current.as_deref()));
        for side in [&base, &current].into_iter().flatten() {
            if side.contains(&0) {
                return Err("binary");
            }
            if std::str::from_utf8(side).is_err() {
                return Err("not_utf8");
            }
        }
        Ok(LoadedReview { root, canonical_dir, repo_rel, abs, base_oid, base, current })
    }

    pub(crate) fn review_local(&self, directory: &Path, scope: &str, raw_path: &str) -> AcpReviewFileDiff {
        match self.load_review(directory, scope, raw_path, RelativeTo::Session) {
            Ok(loaded) => AcpReviewFileDiff {
                available: true,
                reason: None,
                base_text: loaded.base.as_deref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()),
                current_text: loaded.current.as_deref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()),
                base_ref: loaded.base_oid.clone().unwrap_or_else(|| ABSENT.to_owned()),
                current_hash: hash_or_absent(loaded.current.as_deref()),
                path: loaded.repo_rel,
            },
            Err(reason) => review_unavailable(raw_path, reason),
        }
    }

    /// Revert one hunk of the net diff the view showed. Nothing is written when
    /// the base or the file on disk no longer matches what was reviewed.
    pub(crate) fn revert_hunk_local(
        &mut self,
        directory: &Path,
        scope: &str,
        raw_path: &str,
        base_ref: &str,
        expected_hash: &str,
        hunk: AcpHunkRange,
    ) -> Result<AcpHunkRevertResult, String> {
        let outcome = |status: &'static str, reason: Option<&'static str>, path: &str| AcpHunkRevertResult {
            status,
            reason,
            path: path.to_owned(),
            undo_id: None,
        };
        let loaded = match self.load_review(directory, scope, raw_path, RelativeTo::Repo) {
            Ok(loaded) => loaded,
            Err(reason) => return Ok(outcome("unavailable", Some(reason), raw_path)),
        };
        let path = loaded.repo_rel.clone();
        if loaded.base_oid.as_deref().unwrap_or(ABSENT) != base_ref {
            return Ok(outcome("conflict", Some("base_changed"), &path));
        }
        if hash_or_absent(loaded.current.as_deref()) != expected_hash {
            return Ok(outcome("conflict", Some("file_changed"), &path));
        }
        let base = loaded.base.as_deref().unwrap_or_default();
        let current = loaded.current.as_deref().unwrap_or_default();
        let Some(next) = splice_hunk(base, current, hunk) else {
            return Ok(outcome("conflict", Some("hunk_mismatch"), &path));
        };
        let abs = check_writable(&loaded.root, &loaded.canonical_dir, &path)?;
        debug_assert_eq!(abs, loaded.abs);
        // A file the scope created and whose last hunk is rejected did not
        // exist before: it is removed rather than left behind empty.
        let remove = loaded.base_oid.is_none() && next.is_empty();
        if remove {
            safe_fs::remove_file_safe(&abs)?;
            if let Some(known) = self.known_after.as_mut() {
                known.remove(&path);
            }
        } else {
            safe_fs::write_bytes_atomic(&abs, &next)?;
            if let Some(known) = self.known_after.as_mut() {
                if let Ok(oids) = git_status::hash_paths(&loaded.root, std::slice::from_ref(&path)) {
                    if let Some(oid) = oids.into_iter().next() {
                        known.insert(path.clone(), oid);
                    }
                }
            }
        }
        let undo_id = self.store_undo(vec![UndoFile {
            path: path.clone(),
            before: loaded.current,
            after_hash: (!remove).then(|| content_hash(&next)),
        }]);
        Ok(AcpHunkRevertResult { status: "reverted", reason: None, path, undo_id: Some(undo_id) })
    }

    /// Write back what the latest revert replaced, only when every path still
    /// hashes to what the revert left; otherwise nothing is written.
    pub(crate) fn undo_local(&mut self, directory: &Path, undo_id: &str) -> Result<AcpUndoResult, String> {
        let outcome = |status: &'static str, reason: Option<&'static str>, paths: Vec<String>| AcpUndoResult {
            status,
            reason,
            paths,
        };
        let Some(record) = self.undo.as_ref().filter(|record| record.id == undo_id) else {
            return Ok(outcome("expired", None, Vec::new()));
        };
        let root = match local_git_root(directory) {
            Ok(root) => root,
            Err(reason) => return Ok(outcome("unavailable", Some(reason), Vec::new())),
        };
        let canonical_dir = safe_fs::canonical_root(directory)?;
        let mut targets = Vec::new();
        let mut changed = Vec::new();
        for file in &record.files {
            let abs = check_writable(&root, &canonical_dir, &file.path)?;
            let now = match safe_fs::read_regular_bytes(&abs, MAX_RESTORE_BLOB_BYTES as u64) {
                Ok(bytes) => Some(bytes.as_deref().map(content_hash)),
                Err(_) => None,
            };
            if now.as_ref() != Some(&file.after_hash) {
                changed.push(file.path.clone());
            }
            targets.push(abs);
        }
        if !changed.is_empty() {
            return Ok(outcome("changed_since_revert", None, changed));
        }
        let record = self.undo.take().expect("undo record checked above");
        let mut paths = Vec::new();
        let mut written = Vec::new();
        for (file, abs) in record.files.iter().zip(&targets) {
            match &file.before {
                Some(bytes) => {
                    safe_fs::write_bytes_atomic(abs, bytes)?;
                    written.push(file.path.clone());
                }
                None => {
                    safe_fs::remove_file_safe(abs)?;
                    if let Some(known) = self.known_after.as_mut() {
                        known.remove(&file.path);
                    }
                }
            }
            paths.push(file.path.clone());
        }
        if let Some(known) = self.known_after.as_mut() {
            if let Ok(oids) = git_status::hash_paths(&root, &written) {
                for (path, oid) in written.into_iter().zip(oids) {
                    known.insert(path, oid);
                }
            }
        }
        Ok(outcome("restored", None, paths))
    }
}

/// Why a hunk review or revert cannot run on this target at all.
fn target_unavailable(target: TargetKind) -> Option<&'static str> {
    match target {
        TargetKind::Local => None,
        TargetKind::Ssh => Some("ssh_unsupported"),
        TargetKind::Endpoint => Some("endpoint_unsupported"),
    }
}

/// A turn that is running, stopping or waiting for an answer must not have
/// its files rewritten underneath it.
fn turn_active(state: &str) -> bool {
    matches!(state, "running" | "stopping" | "waiting_permission")
}

impl Session {
    pub(super) fn capture_checkpoint_before_turn(&self, turn_id: &str, prompt_text: &str) {
        if self.target() != TargetKind::Local {
            return;
        }
        guard(&self.checkpoints).capture_before_turn(&self.directory, turn_id, prompt_text);
    }

    pub(super) fn record_checkpoint_after_turn(&self, turn_id: &str) {
        if self.target() != TargetKind::Local {
            return;
        }
        guard(&self.checkpoints).record_after_turn(&self.directory, turn_id);
    }

    pub(super) fn checkpoints(&self) -> AcpCheckpointList {
        match self.target() {
            TargetKind::Local => guard(&self.checkpoints).list_local(&self.directory),
            TargetKind::Ssh => AcpCheckpointList {
                available: false,
                reason: Some("ssh_unsupported"),
                items: Vec::new(),
            },
            TargetKind::Endpoint => AcpCheckpointList {
                available: false,
                reason: Some("endpoint_unsupported"),
                items: Vec::new(),
            },
        }
    }

    pub(super) fn preview_revert(&self, turn_id: &str, path: Option<&str>) -> Result<AcpRevertPreview, String> {
        match self.target() {
            TargetKind::Local => guard(&self.checkpoints).preview_local(&self.directory, turn_id, path),
            TargetKind::Ssh => Err("远程 SSH 会话暂不支持本地 Checkpoint 回退".into()),
            TargetKind::Endpoint => Err("HTTP/WebSocket 端点会话不支持 Checkpoint 回退".into()),
        }
    }

    /// True while a turn exists or the session is running, stopping or waiting
    /// for an answer.
    fn revert_blocked(&self) -> bool {
        if guard(&self.turn).is_some() {
            return true;
        }
        let state: &str = *guard(&self.state);
        turn_active(state)
    }

    /// Run a write on the checkpoint store unless a turn is active. The check
    /// is made while the store is locked: a new turn takes the same lock to
    /// capture its checkpoint before its prompt is written, so a revert that
    /// passed the check finishes before that prompt leaves, and a turn that
    /// already exists refuses the revert. Lock order: checkpoints, then the
    /// turn and state, each held only for the check.
    fn with_idle_checkpoints<R>(&self, write: impl FnOnce(&mut CheckpointStore) -> R) -> Option<R> {
        let mut store = guard(&self.checkpoints);
        if self.revert_blocked() {
            return None;
        }
        Some(write(&mut store))
    }

    pub(super) fn revert_checkpoint(&self, turn_id: &str, path: Option<&str>) -> Result<AcpRevertResult, String> {
        let result = match self.target() {
            TargetKind::Local => self
                .with_idle_checkpoints(|store| store.revert_local(&self.directory, turn_id, path))
                .ok_or_else(|| TURN_BUSY_MESSAGE.to_string())??,
            TargetKind::Ssh => return Err("远程 SSH 会话暂不支持本地 Checkpoint 回退".into()),
            TargetKind::Endpoint => return Err("HTTP/WebSocket 端点会话不支持 Checkpoint 回退".into()),
        };
        let total = result.restored.len() + result.deleted.len();
        let mut parts = Vec::new();
        if !result.restored.is_empty() {
            parts.push(format!("恢复 {} 个文件（{}）", result.restored.len(), result.restored.join("、")));
        }
        if !result.deleted.is_empty() {
            parts.push(format!("移除 {} 个新增文件（{}）", result.deleted.len(), result.deleted.join("、")));
        }
        let detail = if total == 0 {
            format!("轮次 {turn_id} 对应的工作区文件与快照一致，无需改动。")
        } else {
            format!(
                "已回退至轮次 {turn_id} 之前的工作区快照：{}。仅恢复本地工作区代码文件，不改写远端对话上下文。",
                parts.join("；")
            )
        };
        self.notice("info", "checkpoint_reverted", detail);
        super::emit_worktree_changed(&self.id, "checkpoint_reverted");
        Ok(result)
    }
}


impl Session {
    /// The checkpoint-net diff of one file (read-only, allowed while a turn runs).
    pub(super) fn review_file_diff(&self, scope: &str, path: &str) -> AcpReviewFileDiff {
        if let Some(reason) = target_unavailable(self.target()) {
            return review_unavailable(path, reason);
        }
        guard(&self.checkpoints).review_local(&self.directory, scope, path)
    }

    pub(super) fn revert_hunk(
        &self,
        scope: &str,
        path: &str,
        base_ref: &str,
        expected_hash: &str,
        hunk: AcpHunkRange,
    ) -> Result<AcpHunkRevertResult, String> {
        let refused = |status: &'static str, reason: Option<&'static str>| AcpHunkRevertResult {
            status,
            reason,
            path: path.to_owned(),
            undo_id: None,
        };
        if let Some(reason) = target_unavailable(self.target()) {
            return Ok(refused("unavailable", Some(reason)));
        }
        let outcome = self
            .with_idle_checkpoints(|store| {
                store.revert_hunk_local(&self.directory, scope, path, base_ref, expected_hash, hunk)
            })
            .unwrap_or_else(|| Ok(refused("turn_busy", None)))?;
        if outcome.status == "reverted" {
            super::emit_worktree_changed(&self.id, "hunk_reverted");
        }
        Ok(outcome)
    }

    pub(super) fn undo_revert(&self, undo_id: &str) -> Result<AcpUndoResult, String> {
        if let Some(reason) = target_unavailable(self.target()) {
            return Ok(AcpUndoResult { status: "unavailable", reason: Some(reason), paths: Vec::new() });
        }
        let Some(result) = self.with_idle_checkpoints(|store| store.undo_local(&self.directory, undo_id)) else {
            return Ok(AcpUndoResult { status: "turn_busy", reason: None, paths: Vec::new() });
        };
        let result = result?;
        if result.status == "restored" {
            self.notice(
                "info",
                "revert_undone",
                format!("已撤销上一次回退，恢复 {} 个文件（{}）。", result.paths.len(), result.paths.join("、")),
            );
            super::emit_worktree_changed(&self.id, "revert_undone");
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Cliora Test")
            .env("GIT_AUTHOR_EMAIL", "test@cliora.local")
            .env("GIT_COMMITTER_NAME", "Cliora Test")
            .env("GIT_COMMITTER_EMAIL", "test@cliora.local")
            .output()
            .expect("git should run");
        assert!(output.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-b", "main"]);
        std::fs::write(dir.path().join("a.txt"), "v0\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "keep\n").unwrap();
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-m", "initial"]);
        dir
    }

    #[test]
    fn checkpoints_restore_single_file_and_whole_turn_without_polluting_git_history() {
        let repo = init_repo();
        let head_before = git(repo.path(), &["rev-parse", "HEAD"]);
        let branch_before = git(repo.path(), &["symbolic-ref", "--short", "HEAD"]);
        let stash_before = git(repo.path(), &["stash", "list"]);

        let mut store = CheckpointStore::default();
        // Turn 1: edits a.txt and creates c.txt
        store.capture_before_turn(repo.path(), "turn-1", "edit a and add c");
        std::fs::write(repo.path().join("a.txt"), "v1\n").unwrap();
        std::fs::write(repo.path().join("c.txt"), "created in turn 1\n").unwrap();
        store.record_after_turn(repo.path(), "turn-1");

        // Turn 2: edits a.txt and b.txt and creates d.txt
        store.capture_before_turn(repo.path(), "turn-2", "edit a/b and add d");
        std::fs::write(repo.path().join("a.txt"), "v2\n").unwrap();
        std::fs::write(repo.path().join("b.txt"), "b-v2\n").unwrap();
        std::fs::write(repo.path().join("d.txt"), "created in turn 2\n").unwrap();
        store.record_after_turn(repo.path(), "turn-2");

        // Capturing checkpoints must never touch HEAD, branch, real index, or stash.
        assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), head_before);
        assert_eq!(git(repo.path(), &["symbolic-ref", "--short", "HEAD"]), branch_before);
        assert_eq!(git(repo.path(), &["stash", "list"]), stash_before);
        assert_eq!(git(repo.path(), &["diff", "--cached", "--name-only"]), "", "real .git/index must stay untouched");

        let list = store.list_local(repo.path());
        assert!(list.available);
        assert_eq!(list.items.len(), 2);

        // Single-file revert: revert only a.txt to before turn-2 ("v1\n").
        let single_preview = store.preview_local(repo.path(), "turn-2", Some("a.txt")).unwrap();
        assert!(!single_preview.has_external_conflicts);
        assert_eq!(single_preview.files.len(), 1);
        assert_eq!(single_preview.files[0].action, "restore");

        let single_res = store.revert_local(repo.path(), "turn-2", Some("a.txt")).unwrap();
        assert_eq!(single_res.restored, vec!["a.txt"]);
        assert!(single_res.deleted.is_empty());
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "v1\n");
        assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "b-v2\n");
        assert!(repo.path().join("d.txt").exists());

        // Whole-turn revert to before turn-1: restores a.txt/b.txt and deletes c.txt/d.txt.
        let full_preview = store.preview_local(repo.path(), "turn-1", None).unwrap();
        assert!(!full_preview.has_external_conflicts);
        let full_res = store.revert_local(repo.path(), "turn-1", None).unwrap();
        assert_eq!(full_res.restored, vec!["a.txt", "b.txt"]);
        assert_eq!(full_res.deleted, vec!["c.txt", "d.txt"]);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "v0\n");
        assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "keep\n");
        assert!(!repo.path().join("c.txt").exists());
        assert!(!repo.path().join("d.txt").exists());

        assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), head_before);
        assert_eq!(git(repo.path(), &["stash", "list"]), stash_before);
    }

    #[test]
    fn manual_external_edits_flag_conflicts_before_revert() {
        let repo = init_repo();
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "agent edit");
        std::fs::write(repo.path().join("a.txt"), "agent-edit\n").unwrap();
        store.record_after_turn(repo.path(), "turn-1");

        // User manually modifies a.txt after the turn finished.
        std::fs::write(repo.path().join("a.txt"), "manual-user-edit\n").unwrap();
        let preview = store.preview_local(repo.path(), "turn-1", None).unwrap();
        assert!(preview.has_external_conflicts);
        assert_eq!(preview.files.len(), 1);
        assert!(preview.files[0].external_modified);
    }

    #[test]
    fn single_file_revert_preserves_external_conflict_warning_for_other_manually_edited_files() {
        let repo = init_repo();
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "edit a and b");
        std::fs::write(repo.path().join("a.txt"), "agent-a\n").unwrap();
        std::fs::write(repo.path().join("b.txt"), "agent-b\n").unwrap();
        store.record_after_turn(repo.path(), "turn-1");

        // User manually edits b.txt after Turn 1 finishes.
        std::fs::write(repo.path().join("b.txt"), "manual-b\n").unwrap();

        // Revert only a.txt back to before Turn 1.
        let reverted = store.revert_local(repo.path(), "turn-1", Some("a.txt")).unwrap();
        assert_eq!(reverted.restored, vec!["a.txt"]);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "v0\n");

        // Previewing b.txt against Turn 1 must STILL flag external_modified == true.
        let preview_b = store.preview_local(repo.path(), "turn-1", Some("b.txt")).unwrap();
        assert!(preview_b.has_external_conflicts, "b.txt 外部冲突告警不得被单文件回退 a.txt 吞掉");
        assert_eq!(preview_b.files.len(), 1);
        assert_eq!(preview_b.files[0].path, "b.txt");
        assert!(preview_b.files[0].external_modified);
    }

    #[test]
    fn non_git_directory_and_escape_paths_are_rejected() {
        let plain = tempfile::tempdir().unwrap();
        let store = CheckpointStore::default();
        let list = store.list_local(plain.path());
        assert!(!list.available);
        assert_eq!(list.reason, Some("not_git_repo"));
        assert!(store.preview_local(plain.path(), "turn-1", None).is_err());

        // Subdirectory isolation: session rooted in `sub/` must not touch `a.txt` outside `sub/`.
        let repo = init_repo();
        let sub_dir = repo.path().join("sub");
        std::fs::create_dir_all(&sub_dir).unwrap();
        std::fs::write(sub_dir.join("inside.txt"), "in0\n").unwrap();
        let mut sub_store = CheckpointStore::default();
        sub_store.capture_before_turn(&sub_dir, "turn-1", "sub turn");
        std::fs::write(repo.path().join("a.txt"), "outside-changed\n").unwrap();
        std::fs::write(sub_dir.join("inside.txt"), "in1\n").unwrap();
        sub_store.record_after_turn(&sub_dir, "turn-1");

        let preview = sub_store.preview_local(&sub_dir, "turn-1", None).unwrap();
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "sub/inside.txt");
        assert!(sub_store.preview_local(&sub_dir, "turn-1", Some("a.txt")).is_err());
        assert!(sub_store.preview_local(&sub_dir, "turn-1", Some("../a.txt")).is_err());

        // Absolute path inside `sub/` is normalized to repo-relative `sub/inside.txt` and accepted.
        let inside_abs = sub_dir.join("inside.txt").display().to_string();
        let abs_preview = sub_store.preview_local(&sub_dir, "turn-1", Some(&inside_abs)).unwrap();
        assert_eq!(abs_preview.path.as_deref(), Some("sub/inside.txt"));
        assert_eq!(abs_preview.files.len(), 1);
        assert_eq!(abs_preview.files[0].path, "sub/inside.txt");
        let abs_revert = sub_store.revert_local(&sub_dir, "turn-1", Some(&inside_abs)).unwrap();
        assert_eq!(abs_revert.restored, vec!["sub/inside.txt"]);
        assert_eq!(std::fs::read_to_string(sub_dir.join("inside.txt")).unwrap(), "in0\n");

        // Absolute path outside `sub/` (even inside the same Git repo) is rejected.
        let outside_in_repo_abs = repo.path().join("a.txt").display().to_string();
        assert!(sub_store.preview_local(&sub_dir, "turn-1", Some(&outside_in_repo_abs)).is_err());
        let outside_repo_abs = plain.path().join("other.txt").display().to_string();
        assert!(sub_store.preview_local(&sub_dir, "turn-1", Some(&outside_repo_abs)).is_err());
    }

    fn hunk(old_start: usize, old_count: usize, new_start: usize, new_count: usize) -> AcpHunkRange {
        AcpHunkRange { old_start, old_count, new_start, new_count }
    }

    fn splice(base: &str, current: &str, range: AcpHunkRange) -> String {
        String::from_utf8(splice_hunk(base.as_bytes(), current.as_bytes(), range).expect("hunk fits")).unwrap()
    }

    #[test]
    fn splice_reverts_first_middle_and_last_hunks_independently() {
        let base = "a\nb\nc\nd\ne\nf\ng\n";
        let current = "A\nb\nc\nD\ne\nf\nG\n";
        // First hunk: line 1 only.
        assert_eq!(splice(base, current, hunk(1, 1, 1, 1)), "a\nb\nc\nD\ne\nf\nG\n");
        // Middle hunk: line 4 only, the others stay.
        assert_eq!(splice(base, current, hunk(4, 1, 4, 1)), "A\nb\nc\nd\ne\nf\nG\n");
        // Last hunk: line 7 only.
        assert_eq!(splice(base, current, hunk(7, 1, 7, 1)), "A\nb\nc\nD\ne\nf\ng\n");
        // A pure insertion is removed, a pure deletion is put back in place.
        assert_eq!(splice("a\nb\n", "a\nx\nb\n", hunk(2, 0, 2, 1)), "a\nb\n");
        assert_eq!(splice("a\nx\nb\n", "a\nb\n", hunk(2, 1, 2, 0)), "a\nx\nb\n");
        // A hunk at the very start of the file.
        assert_eq!(splice("b\n", "a\nb\n", hunk(1, 0, 1, 1)), "b\n");
        // A range that does not fit is refused.
        assert!(splice_hunk(b"a\n", b"b\n", hunk(3, 1, 1, 1)).is_none());
        assert!(splice_hunk(b"a\n", b"b\n", hunk(0, 1, 1, 1)).is_none());
        assert!(splice_hunk(b"a\n", b"b\n", hunk(1, 0, 1, 0)).is_none());
    }

    #[test]
    fn splice_keeps_crlf_and_the_final_newline_byte_for_byte() {
        let base = "one\r\ntwo\r\nthree\r\n";
        let current = "one\r\nTWO\r\nthree\r\n";
        assert_eq!(splice(base, current, hunk(2, 1, 2, 1)), base);
        // The base had no final newline; reverting the last hunk restores that.
        assert_eq!(splice("a\nb", "a\nb\nc\n", hunk(3, 0, 3, 1)), "a\nb");
        assert_eq!(splice("a\nb", "a\nB\n", hunk(2, 1, 2, 1)), "a\nb");
        // The base ended with a newline and the agent dropped it with its edit.
        assert_eq!(splice("a\nb\n", "a\nB", hunk(2, 1, 2, 1)), "a\nb\n");
        // A hunk not touching the end keeps the current file's ending.
        assert_eq!(splice("a\nb\nc", "A\nb\nc", hunk(1, 1, 1, 1)), "a\nb\nc");
        // CRLF lines without a final newline.
        assert_eq!(splice("x\r\ny", "x\r\nY\r\nz", hunk(2, 1, 2, 2)), "x\r\ny");
    }

    #[test]
    fn base_lines_put_after_an_unterminated_last_line_stay_separate_lines() {
        // A trailing deletion: the file on disk lost its final newline with the line.
        assert_eq!(splice("e\nc\na", "e\nc", hunk(3, 1, 3, 0)), "e\nc\na");
        assert_eq!(splice("e\nc\na\n", "e\nc", hunk(3, 1, 3, 0)), "e\nc\na\n");
        // A multi-line deletion after a file with no final newline.
        assert_eq!(splice("a\nb\nc\nd", "a\nb", hunk(3, 2, 3, 0)), "a\nb\nc\nd");
        assert_eq!(splice("a\nb\nc\nd\n", "a\nb", hunk(3, 2, 3, 0)), "a\nb\nc\nd\n");
        // The added line break follows the file's convention.
        assert_eq!(splice("a\r\nb\r\nc\r\n", "a\r\nb", hunk(3, 1, 3, 0)), "a\r\nb\r\nc\r\n");
        // A base slice ending without a terminator, followed by current lines.
        assert_eq!(splice("a\nx", "a\ny\nz\n", hunk(2, 1, 2, 1)), "a\nx\nz\n");
        // Hunks reverted from the last to the first give back the base lines.
        let base = "b\nd\nc\ne\na\nc\n";
        let step = splice(base, "a", hunk(6, 1, 2, 0));
        assert_eq!(step, "a\nc\n");
        assert_eq!(splice(base, &step, hunk(1, 4, 1, 0)), base);
    }

    #[test]
    fn a_normalized_lf_base_is_read_in_the_crlf_convention_of_the_file() {
        let aligned = align_line_endings(b"a\nb\n".to_vec(), Some(b"a\r\nB\r\n"));
        assert_eq!(aligned, b"a\r\nb\r\n");
        // Mixed endings on disk, a base that already has CR, or no current file: unchanged.
        assert_eq!(align_line_endings(b"a\nb\n".to_vec(), Some(b"a\r\nb\n")), b"a\nb\n");
        assert_eq!(align_line_endings(b"a\r\nb\n".to_vec(), Some(b"a\r\nb\r\n")), b"a\r\nb\n");
        assert_eq!(align_line_endings(b"a\nb\n".to_vec(), None), b"a\nb\n");
        assert_eq!(align_line_endings(b"a\nb\n".to_vec(), Some(b"single line")), b"a\nb\n");

        // End to end: a repository that stores LF and checks out CRLF reviews only the real edit.
        let repo = init_repo();
        std::fs::write(repo.path().join(".gitattributes"), "*.txt text eol=crlf\n").unwrap();
        std::fs::write(repo.path().join("e.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
        git(repo.path(), &["add", "."]);
        git(repo.path(), &["commit", "-m", "crlf"]);
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "edit e");
        std::fs::write(repo.path().join("e.txt"), "one\r\nTWO\r\nthree\r\n").unwrap();
        store.record_after_turn(repo.path(), "turn-1");
        let review = store.review_local(repo.path(), "turn", "e.txt");
        assert_eq!(review.base_text.as_deref(), Some("one\r\ntwo\r\nthree\r\n"));
        let reverted = store
            .revert_hunk_local(repo.path(), "turn", "e.txt", &review.base_ref, &review.current_hash, hunk(2, 1, 2, 1))
            .unwrap();
        assert_eq!(reverted.status, "reverted");
        assert_eq!(std::fs::read(repo.path().join("e.txt")).unwrap(), b"one\r\ntwo\r\nthree\r\n");
    }

    fn write(repo: &Path, name: &str, text: &str) {
        std::fs::write(repo.join(name), text).unwrap();
    }

    fn read(repo: &Path, name: &str) -> String {
        std::fs::read_to_string(repo.join(name)).unwrap()
    }

    fn multi_hunk_repo() -> (tempfile::TempDir, CheckpointStore) {
        let repo = init_repo();
        write(repo.path(), "m.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n");
        git(repo.path(), &["add", "."]);
        git(repo.path(), &["commit", "-m", "multi"]);
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "edit m");
        write(repo.path(), "m.txt", "one\n2\n3\n4\nfive\n6\n7\n8\nnine\n");
        store.record_after_turn(repo.path(), "turn-1");
        (repo, store)
    }

    #[test]
    fn hunk_revert_rewrites_only_that_hunk_and_undo_restores_the_bytes() {
        let (repo, mut store) = multi_hunk_repo();
        let review = store.review_local(repo.path(), "turn", "m.txt");
        assert!(review.available, "{review:?}");
        assert_eq!(review.path, "m.txt");
        assert_eq!(review.base_text.as_deref(), Some("1\n2\n3\n4\n5\n6\n7\n8\n9\n"));
        assert_eq!(review.current_text.as_deref(), Some("one\n2\n3\n4\nfive\n6\n7\n8\nnine\n"));
        let before_revert = std::fs::read(repo.path().join("m.txt")).unwrap();

        let reverted = store
            .revert_hunk_local(repo.path(), "turn", "m.txt", &review.base_ref, &review.current_hash, hunk(5, 1, 5, 1))
            .unwrap();
        assert_eq!(reverted.status, "reverted");
        assert_eq!(read(repo.path(), "m.txt"), "one\n2\n3\n4\n5\n6\n7\n8\nnine\n");
        let undo_id = reverted.undo_id.expect("a hunk revert offers undo");

        // The hunk revert is now the known state: a whole-turn preview sees no external edit.
        let preview = store.preview_local(repo.path(), "turn-1", Some("m.txt")).unwrap();
        assert!(!preview.has_external_conflicts);

        let undone = store.undo_local(repo.path(), &undo_id).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(undone.paths, vec!["m.txt"]);
        assert_eq!(std::fs::read(repo.path().join("m.txt")).unwrap(), before_revert);
        // An undo is consumed.
        assert_eq!(store.undo_local(repo.path(), &undo_id).unwrap().status, "expired");
    }

    #[test]
    fn a_subdirectory_session_reviews_reverts_and_undoes_a_hunk() {
        let repo = init_repo();
        let sub = repo.path().join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        write(&sub, "m.txt", "1\n2\n3\n4\n5\n");
        git(repo.path(), &["add", "."]);
        git(repo.path(), &["commit", "-m", "sub"]);
        let mut store = CheckpointStore::default();
        store.capture_before_turn(&sub, "turn-1", "edit sub/m");
        write(&sub, "m.txt", "one\n2\n3\n4\nfive\n");
        store.record_after_turn(&sub, "turn-1");

        // A tool reports the path relative to the session or absolute; the
        // review answers with the repository-relative path.
        let review = store.review_local(&sub, "turn", "m.txt");
        assert!(review.available, "{review:?}");
        assert_eq!(review.path, "sub/m.txt");
        let absolute = sub.join("m.txt").display().to_string();
        assert_eq!(store.review_local(&sub, "turn", &absolute).path, "sub/m.txt");
        let before_revert = std::fs::read(sub.join("m.txt")).unwrap();

        // The revert takes the path the review returned.
        let reverted = store
            .revert_hunk_local(&sub, "turn", &review.path, &review.base_ref, &review.current_hash, hunk(5, 1, 5, 1))
            .unwrap();
        assert_eq!(reverted.status, "reverted", "{reverted:?}");
        assert_eq!(reverted.path, "sub/m.txt");
        assert_eq!(read(&sub, "m.txt"), "one\n2\n3\n4\n5\n");
        let undone = store.undo_local(&sub, reverted.undo_id.as_deref().unwrap()).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(undone.paths, vec!["sub/m.txt"]);
        assert_eq!(std::fs::read(sub.join("m.txt")).unwrap(), before_revert);

        // A repository-relative path outside the session directory is refused.
        let outside = store
            .revert_hunk_local(&sub, "turn", "a.txt", ABSENT, ABSENT, hunk(1, 1, 1, 1))
            .unwrap();
        assert_eq!(outside.status, "unavailable");
        assert_eq!(outside.reason, Some("outside"));
        assert_eq!(read(repo.path(), "a.txt"), "v0\n");
    }

    #[test]
    fn rejecting_the_only_hunk_of_a_created_file_removes_it_and_undo_recreates_it() {
        let repo = init_repo();
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "add n");
        write(repo.path(), "n.txt", "new\nfile\n");
        store.record_after_turn(repo.path(), "turn-1");
        let review = store.review_local(repo.path(), "turn", "n.txt");
        assert_eq!(review.base_ref, ABSENT);
        let reverted = store
            .revert_hunk_local(repo.path(), "turn", &review.path, &review.base_ref, &review.current_hash, hunk(1, 0, 1, 2))
            .unwrap();
        assert_eq!(reverted.status, "reverted");
        assert!(!repo.path().join("n.txt").exists(), "the created file is removed, not left empty");
        // The removal is the known state: a whole-turn preview sees no external edit.
        assert!(!store.preview_local(repo.path(), "turn-1", None).unwrap().has_external_conflicts);

        let undone = store.undo_local(repo.path(), reverted.undo_id.as_deref().unwrap()).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(read(repo.path(), "n.txt"), "new\nfile\n");
    }

    #[test]
    fn hunk_revert_refuses_a_changed_file_or_base_without_writing() {
        let (repo, mut store) = multi_hunk_repo();
        let review = store.review_local(repo.path(), "turn", "m.txt");
        // The file changed after the review was shown.
        write(repo.path(), "m.txt", "one\n2\n3\n4\nfive\n6\n7\n8\nNINE\n");
        let before = std::fs::read(repo.path().join("m.txt")).unwrap();
        let conflict = store
            .revert_hunk_local(repo.path(), "turn", "m.txt", &review.base_ref, &review.current_hash, hunk(1, 1, 1, 1))
            .unwrap();
        assert_eq!(conflict.status, "conflict");
        assert_eq!(conflict.reason, Some("file_changed"));
        assert!(conflict.undo_id.is_none());
        assert_eq!(std::fs::read(repo.path().join("m.txt")).unwrap(), before);

        let fresh = store.review_local(repo.path(), "turn", "m.txt");
        let wrong_base = store
            .revert_hunk_local(repo.path(), "turn", "m.txt", "0000000000000000000000000000000000000000", &fresh.current_hash, hunk(1, 1, 1, 1))
            .unwrap();
        assert_eq!(wrong_base.reason, Some("base_changed"));
        let misfit = store
            .revert_hunk_local(repo.path(), "turn", "m.txt", &fresh.base_ref, &fresh.current_hash, hunk(40, 1, 40, 1))
            .unwrap();
        assert_eq!(misfit.reason, Some("hunk_mismatch"));
        assert_eq!(std::fs::read(repo.path().join("m.txt")).unwrap(), before);
    }

    #[test]
    fn undo_is_refused_once_the_reverted_file_changes_again() {
        let (repo, mut store) = multi_hunk_repo();
        let review = store.review_local(repo.path(), "turn", "m.txt");
        let reverted = store
            .revert_hunk_local(repo.path(), "turn", "m.txt", &review.base_ref, &review.current_hash, hunk(1, 1, 1, 1))
            .unwrap();
        write(repo.path(), "m.txt", "edited after revert\n");
        let refused = store.undo_local(repo.path(), reverted.undo_id.as_deref().unwrap()).unwrap();
        assert_eq!(refused.status, "changed_since_revert");
        assert_eq!(refused.paths, vec!["m.txt"]);
        assert_eq!(read(repo.path(), "m.txt"), "edited after revert\n");
    }

    #[test]
    fn whole_turn_revert_offers_an_undo_that_recreates_and_removes_files() {
        let repo = init_repo();
        let mut store = CheckpointStore::default();
        store.capture_before_turn(repo.path(), "turn-1", "edit a, add c, drop b");
        write(repo.path(), "a.txt", "agent\n");
        write(repo.path(), "c.txt", "new file\n");
        std::fs::remove_file(repo.path().join("b.txt")).unwrap();
        store.record_after_turn(repo.path(), "turn-1");

        let result = store.revert_local(repo.path(), "turn-1", None).unwrap();
        assert_eq!(result.restored, vec!["a.txt", "b.txt"]);
        assert_eq!(result.deleted, vec!["c.txt"]);
        let undo_id = result.undo_id.expect("a revert that changed files offers undo");
        assert_eq!(read(repo.path(), "a.txt"), "v0\n");
        assert!(!repo.path().join("c.txt").exists());

        let undone = store.undo_local(repo.path(), &undo_id).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(read(repo.path(), "a.txt"), "agent\n");
        assert_eq!(read(repo.path(), "c.txt"), "new file\n");
        assert!(!repo.path().join("b.txt").exists());

        // A newer revert replaces the record: the old id is expired.
        let again = store.revert_local(repo.path(), "turn-1", Some("a.txt")).unwrap();
        assert!(again.undo_id.is_some());
        assert_eq!(store.undo_local(repo.path(), &undo_id).unwrap().status, "expired");
        // A revert that changes nothing leaves no undo.
        let noop = store.revert_local(repo.path(), "turn-1", Some("a.txt")).unwrap();
        assert!(noop.undo_id.is_none());
    }

    #[test]
    fn review_is_unavailable_outside_local_git_and_for_unsupported_files() {
        let plain = tempfile::tempdir().unwrap();
        std::fs::write(plain.path().join("x.txt"), "x\n").unwrap();
        let mut store = CheckpointStore::default();
        let review = store.review_local(plain.path(), "turn", "x.txt");
        assert!(!review.available);
        assert_eq!(review.reason, Some("not_git_repo"));
        let refused = store.revert_hunk_local(plain.path(), "turn", "x.txt", ABSENT, ABSENT, hunk(1, 1, 1, 1)).unwrap();
        assert_eq!(refused.status, "unavailable");
        assert_eq!(std::fs::read_to_string(plain.path().join("x.txt")).unwrap(), "x\n");

        let repo = init_repo();
        let mut store = CheckpointStore::default();
        assert_eq!(store.review_local(repo.path(), "turn", "a.txt").reason, Some("no_checkpoint"));
        store.capture_before_turn(repo.path(), "turn-1", "binary");
        std::fs::write(repo.path().join("bin.dat"), b"\x00\x01\x02").unwrap();
        assert_eq!(store.review_local(repo.path(), "turn", "bin.dat").reason, Some("binary"));
        std::fs::write(repo.path().join("big.txt"), "x".repeat(MAX_REVIEW_BYTES as usize + 1)).unwrap();
        assert_eq!(store.review_local(repo.path(), "turn", "big.txt").reason, Some("too_large"));
        assert_eq!(store.review_local(repo.path(), "worktree", "a.txt").reason, Some("unsupported_scope"));
        assert_eq!(store.review_local(repo.path(), "turn", "../outside.txt").reason, Some("outside"));
        // A file created by the turn reviews against an absent base.
        std::fs::write(repo.path().join("new.txt"), "fresh\n").unwrap();
        let created = store.review_local(repo.path(), "turn", "new.txt");
        assert!(created.available);
        assert_eq!(created.base_text, None);
        assert_eq!(created.base_ref, ABSENT);

        assert_eq!(target_unavailable(TargetKind::Ssh), Some("ssh_unsupported"));
        assert_eq!(target_unavailable(TargetKind::Endpoint), Some("endpoint_unsupported"));
        assert_eq!(target_unavailable(TargetKind::Local), None);
        for state in ["running", "stopping", "waiting_permission"] {
            assert!(turn_active(state), "{state}");
        }
        for state in ["ready", "starting", "closed", "failed", "auth_required"] {
            assert!(!turn_active(state), "{state}");
        }
    }

    #[test]
    fn a_running_turn_refuses_every_revert_and_undo() {
        use crate::acp::tests::{pair, spec, wait_for};
        let repo = init_repo();
        let (io, mut agent) = pair();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let prompt = agent.next_line();
            assert_eq!(prompt["method"], "session/prompt");
            released.recv().unwrap();
            agent.send(serde_json::json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }));
            agent.stay_connected();
        });
        let snap = crate::acp::open(spec(repo.path()), io).unwrap();
        crate::acp::prompt(&snap.id, "edit a").unwrap();
        wait_for(
            || (crate::acp::snapshot(&snap.id).ok()?.state == "running").then_some(()),
            "轮次进入运行态",
        );
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        let before = std::fs::read(repo.path().join("a.txt")).unwrap();

        let busy = crate::acp::revert_checkpoint(&snap.id, "turn-1", None).unwrap_err();
        assert_eq!(busy, TURN_BUSY_MESSAGE);
        let review = crate::acp::review_file_diff(&snap.id, "turn", "a.txt").unwrap();
        assert!(review.available, "review stays readable while a turn runs: {review:?}");
        let hunk_busy = crate::acp::revert_hunk(&snap.id, "turn", "a.txt", &review.base_ref, &review.current_hash, hunk(1, 1, 1, 1)).unwrap();
        assert_eq!(hunk_busy.status, "turn_busy");
        assert_eq!(crate::acp::undo_revert(&snap.id, "undo-1").unwrap().status, "turn_busy");
        assert_eq!(std::fs::read(repo.path().join("a.txt")).unwrap(), before);

        release.send(()).unwrap();
        crate::acp::wait_until_idle(&snap.id, std::time::Duration::from_secs(8)).unwrap();
        let review = crate::acp::review_file_diff(&snap.id, "turn", "a.txt").unwrap();
        let reverted = crate::acp::revert_hunk(&snap.id, "turn", "a.txt", &review.base_ref, &review.current_hash, hunk(1, 1, 1, 1)).unwrap();
        assert_eq!(reverted.status, "reverted");
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "v0\n");
        let undone = crate::acp::undo_revert(&snap.id, reverted.undo_id.as_deref().unwrap()).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "agent\n");
        assert!(crate::acp::snapshot(&snap.id).unwrap().timeline.iter().any(|item| matches!(
            item,
            crate::acp::AcpTimelineItem::Notice(notice) if notice.code == "revert_undone"
        )));
        crate::acp::close(&snap.id).unwrap();
        worker.join().unwrap();
    }
}
