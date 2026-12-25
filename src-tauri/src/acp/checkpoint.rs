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
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::services::TargetKind;
use super::worktree_diff::{local_git_root, plain_relative};
use super::{guard, timeline, Session};
use crate::database::Database;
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
    before_tree_oid: String,
    after_tree_oid: Option<String>,
    /// Files modified by this turn (populated when the turn finishes).
    turn_changed_paths: Vec<String>,
    /// Files externally changed between the previous turn end and this turn start.
    external_before_turn: HashSet<String>,
}

/// Compact persisted row stored in SQLite `acp_turn_checkpoints` (migration v44).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PersistedCheckpoint {
    pub turn_id: String,
    pub prompt_preview: String,
    pub created_at_ms: u64,
    pub before_tree_oid: String,
    pub after_tree_oid: Option<String>,
    pub changed_paths: Vec<String>,
    pub external_before_turn: Vec<String>,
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
    /// Latest known workspace tree OID recorded at the end of the most recent
    /// finished turn (or restored from SQLite).
    known_after_tree_oid: Option<String>,
    /// Incremental per-path blob OID overrides on top of `known_after_tree_oid`
    /// after partial reverts/hunk reverts/undos, avoiding full-repo maps in memory.
    known_after_overrides: HashMap<String, Option<String>>,
    /// Whether SQLite persistence has already been checked for this session.
    hydrated: bool,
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

/// Dual of `splice_hunk`: apply the `new` lines of `hunk` from `current` onto
/// `base`, preserving line endings and trailing-newline semantics.
pub(crate) fn apply_hunk(base: &[u8], current: &[u8], hunk: AcpHunkRange) -> Option<Vec<u8>> {
    splice_hunk(
        current,
        base,
        AcpHunkRange {
            old_start: hunk.new_start,
            old_count: hunk.new_count,
            new_start: hunk.old_start,
            new_count: hunk.old_count,
        },
    )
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

fn git_cmd_with_stdin(
    cwd: &Path,
    args: &[&str],
    index_file: Option<&Path>,
    stdin_bytes: &[u8],
) -> Result<(bool, Vec<u8>), &'static str> {
    let git = git_status::find_git().ok_or("git_missing")?;
    let mut cmd = crate::background_process::command(git);
    cmd.arg("-C")
        .arg(git_status::git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(index) = index_file {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let mut child = cmd.spawn().map_err(|_| "git_missing")?;
    if let Some(mut stdin) = child.stdin.take() {
        let payload = stdin_bytes.to_vec();
        let writer = std::thread::spawn(move || stdin.write_all(&payload));
        let output = child.wait_with_output().map_err(|_| "read_failed")?;
        let _ = writer.join();
        return Ok((output.status.success(), output.stdout));
    }
    let output = child.wait_with_output().map_err(|_| "read_failed")?;
    Ok((output.status.success(), output.stdout))
}

/// Verify that a stored tree OID still exists in the Git object store (not pruned by `git gc`).
pub(crate) fn git_tree_exists(root: &Path, tree_oid: &str) -> bool {
    if !git_status::is_oid(tree_oid) {
        return false;
    }
    let spec = format!("{tree_oid}^{{tree}}");
    git_cmd(root, &["cat-file", "-e", &spec], None).is_ok_and(|(ok, _)| ok)
}

/// Resolve a single regular-file blob OID from `tree_ish` without scanning the whole repository.
pub(crate) fn ls_tree_single_blob(
    root: &Path,
    tree_ish: &str,
    repo_rel: &str,
) -> Result<Option<String>, &'static str> {
    if !plain_relative(repo_rel) {
        return Ok(None);
    }
    let (ok, bytes) = git_cmd(root, &["--literal-pathspecs", "ls-tree", "-z", tree_ish, "--", repo_rel], None)?;
    if !ok {
        return Ok(None);
    }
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
        let normalized = path.replace('\\', "/");
        if normalized != repo_rel {
            continue;
        }
        let mut parts = meta.split(' ');
        let mode = parts.next().unwrap_or_default();
        let kind = parts.next().unwrap_or_default();
        let oid = parts.next().unwrap_or_default();
        if kind == "blob" && (mode == "100644" || mode == "100755") && git_status::is_oid(oid) {
            return Ok(Some(oid.to_owned()));
        }
    }
    Ok(None)
}

fn is_regular_blob_mode(mode: &str) -> bool {
    mode == "100644" || mode == "100755"
}

type TreeDiffMap = HashMap<String, (Option<String>, Option<String>)>;

/// Parse `git diff-tree -r --raw -z --no-abbrev <tree_a> <tree_b>` into
/// `path -> (tree_a_blob_oid, tree_b_blob_oid)` for regular files inside `prefix`.
/// Only touches changed subtrees in O(changed_files) time.
fn diff_tree_raw(
    root: &Path,
    tree_a: &str,
    tree_b: &str,
    prefix: &str,
) -> Result<TreeDiffMap, &'static str> {
    if tree_a == tree_b {
        return Ok(HashMap::new());
    }
    let (ok, bytes) = git_cmd(root, &["diff-tree", "-r", "--raw", "-z", "--no-abbrev", tree_a, tree_b], None)?;
    if !ok {
        return Err("read_failed");
    }
    let tokens: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut map = HashMap::new();
    let mut idx = 0usize;
    while idx + 1 < tokens.len() {
        let header = tokens[idx];
        let path_bytes = tokens[idx + 1];
        idx += 2;
        if header.is_empty() || path_bytes.is_empty() {
            continue;
        }
        let (Ok(meta), Ok(raw_path)) = (std::str::from_utf8(header), std::str::from_utf8(path_bytes)) else {
            continue;
        };
        let Some(rest) = meta.strip_prefix(':') else {
            continue;
        };
        let mut parts = rest.split(' ');
        let src_mode = parts.next().unwrap_or_default();
        let dst_mode = parts.next().unwrap_or_default();
        let src_oid = parts.next().unwrap_or_default();
        let dst_oid = parts.next().unwrap_or_default();
        let path = raw_path.replace('\\', "/");
        if !within_session_prefix(&path, prefix) {
            continue;
        }
        let a_oid = (is_regular_blob_mode(src_mode) && git_status::is_oid(src_oid)).then(|| src_oid.to_owned());
        let b_oid = (is_regular_blob_mode(dst_mode) && git_status::is_oid(dst_oid)).then(|| dst_oid.to_owned());
        if a_oid != b_oid {
            map.insert(path, (a_oid, b_oid));
        }
    }
    Ok(map)
}

/// Changed regular-file paths inside `prefix` between two Git trees.
fn diff_tree_paths(root: &Path, tree_a: &str, tree_b: &str, prefix: &str) -> Result<Vec<String>, &'static str> {
    if tree_a == tree_b {
        return Ok(Vec::new());
    }
    let diff = diff_tree_raw(root, tree_a, tree_b, prefix)?;
    let mut paths: Vec<String> = diff.into_keys().collect();
    paths.sort();
    Ok(paths)
}

/// Parse dirty/untracked/deleted/renamed paths from `git status --porcelain=v2 -z --untracked-files=all`.
fn collect_dirty_paths(root: &Path, prefix: &str) -> Result<Vec<String>, &'static str> {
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
    Ok(dirty_paths)
}

/// Current worktree overlay vs `HEAD`: returns `path -> Some(current_oid)` for
/// existing regular dirty/untracked files and `path -> None` for deleted/non-regular
/// dirty paths. Only hashes dirty paths without reading clean files.
fn dirty_worktree_overlay(root: &Path, prefix: &str) -> Result<HashMap<String, Option<String>>, &'static str> {
    let dirty_paths = collect_dirty_paths(root, prefix)?;
    let mut overlay = HashMap::with_capacity(dirty_paths.len());
    let mut existing = Vec::new();
    for path in dirty_paths {
        let abs = root.join(&path);
        match std::fs::symlink_metadata(&abs) {
            Ok(meta) if meta.file_type().is_file() && !meta.file_type().is_symlink() => {
                existing.push(path);
            }
            _ => {
                overlay.insert(path, None);
            }
        }
    }
    if !existing.is_empty() {
        let hashes = git_status::hash_paths(root, &existing)?;
        for (path, oid) in existing.into_iter().zip(hashes) {
            overlay.insert(path, Some(oid));
        }
    }
    Ok(overlay)
}

/// Lightweight immutable tree capture using a temporary `GIT_INDEX_FILE`.
///
/// - Clean worktree with `HEAD`: directly reuses `HEAD^{tree}` in one command.
/// - Dirty worktree: starts temp index from `HEAD` and updates ONLY the dirty
///   paths reported by `git status --porcelain=v2 -z` (never scanning the full
///   repo with `git add -A` + `git ls-tree -r`).
/// - Never modifies `.git/index`, `HEAD`, branches, or `stash`.
fn capture_tree_snapshot_fast(root: &Path) -> Result<String, &'static str> {
    let dirty_paths = collect_dirty_paths(root, "")?;
    let head_tree = git_cmd(root, &["rev-parse", "--verify", "HEAD^{tree}"], None)
        .ok()
        .filter(|(ok, _)| *ok)
        .map(|(_, out)| String::from_utf8_lossy(&out).trim().to_owned())
        .filter(|oid| git_status::is_oid(oid));

    if dirty_paths.is_empty() {
        if let Some(tree_oid) = head_tree {
            return Ok(tree_oid);
        }
    }

    let temp = tempfile::tempdir().map_err(|_| "read_failed")?;
    let temp_index = temp.path().join("index");

    if head_tree.is_some() {
        let (ok, _) = git_cmd(root, &["read-tree", "HEAD"], Some(&temp_index))?;
        if !ok {
            return Err("read_failed");
        }
    }

    let mut stdin_buf = Vec::new();
    let mut needs_full_fallback = false;
    for path in &dirty_paths {
        let abs = root.join(path);
        match std::fs::symlink_metadata(&abs) {
            Ok(meta) if meta.file_type().is_file() && !meta.file_type().is_symlink() => {
                stdin_buf.extend_from_slice(path.as_bytes());
                stdin_buf.push(0);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                stdin_buf.extend_from_slice(path.as_bytes());
                stdin_buf.push(0);
            }
            _ => {
                // Submodule/symlink/typechange edge case: let git handle safely.
                needs_full_fallback = true;
                break;
            }
        }
    }

    let indexed_ok = if needs_full_fallback {
        false
    } else if stdin_buf.is_empty() {
        true
    } else {
        git_cmd_with_stdin(
            root,
            &["update-index", "--add", "--remove", "-z", "--stdin"],
            Some(&temp_index),
            &stdin_buf,
        )
        .map(|(ok, _)| ok)
        .unwrap_or(false)
    };

    if !indexed_ok {
        let (ok, _) = git_cmd(root, &["add", "-A", "--", "."], Some(&temp_index))?;
        if !ok {
            return Err("read_failed");
        }
    }

    let (ok, stdout) = git_cmd(root, &["write-tree"], Some(&temp_index))?;
    if !ok {
        return Err("read_failed");
    }
    let tree_oid = String::from_utf8_lossy(&stdout).trim().to_owned();
    if !git_status::is_oid(&tree_oid) {
        return Err("read_failed");
    }
    Ok(tree_oid)
}

fn canonical_dir_key(directory: &Path) -> String {
    let resolved = safe_fs::canonical_root(directory).unwrap_or_else(|_| directory.to_path_buf());
    safe_fs::display(&resolved)
}

/// Persist a newly captured pre-turn checkpoint in SQLite `acp_turn_checkpoints` (v44).
pub(crate) fn persist_before_turn(
    db: &Database,
    session_id: &str,
    native_session_id: Option<&str>,
    directory: &Path,
    entry: &PersistedCheckpoint,
) -> Result<(), String> {
    let dir_key = canonical_dir_key(directory);
    let changed_json = serde_json::to_string(&entry.changed_paths).map_err(|e| e.to_string())?;
    let external_json = serde_json::to_string(&entry.external_before_turn).map_err(|e| e.to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO acp_turn_checkpoints
               (session_id, native_session_id, directory, turn_id, prompt_preview,
                before_tree_oid, after_tree_oid, changed_paths_json, external_before_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(session_id, turn_id) DO UPDATE SET
               native_session_id = COALESCE(excluded.native_session_id, acp_turn_checkpoints.native_session_id),
               prompt_preview = excluded.prompt_preview,
               before_tree_oid = excluded.before_tree_oid,
               external_before_json = excluded.external_before_json,
               created_at = excluded.created_at",
            params![
                session_id,
                native_session_id,
                dir_key,
                entry.turn_id,
                entry.prompt_preview,
                entry.before_tree_oid,
                entry.after_tree_oid,
                changed_json,
                external_json,
                i64::try_from(entry.created_at_ms).unwrap_or(i64::MAX),
            ],
        )
        .map_err(|e| e.to_string())?;
        // Keep bounded retention per session.
        conn.execute(
            "DELETE FROM acp_turn_checkpoints
             WHERE session_id = ?1
               AND id NOT IN (
                 SELECT id FROM acp_turn_checkpoints
                 WHERE session_id = ?1
                 ORDER BY created_at DESC, id DESC
                 LIMIT ?2
               )",
            params![session_id, MAX_CHECKPOINTS as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Update `after_tree_oid` and `changed_paths_json` for a finished turn in SQLite.
pub(crate) fn persist_after_turn(
    db: &Database,
    session_id: &str,
    native_session_id: Option<&str>,
    turn_id: &str,
    after_tree_oid: &str,
    changed_paths: &[String],
) -> Result<(), String> {
    let changed_json = serde_json::to_string(changed_paths).map_err(|e| e.to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE acp_turn_checkpoints
             SET after_tree_oid = ?1,
                 changed_paths_json = ?2,
                 native_session_id = COALESCE(?3, native_session_id)
             WHERE session_id = ?4 AND turn_id = ?5",
            params![after_tree_oid, changed_json, native_session_id, session_id, turn_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Associate already-persisted checkpoint rows of `session_id` with its bound `native_session_id`.
pub(crate) fn backfill_native_session_id(
    db: &Database,
    session_id: &str,
    native_session_id: &str,
) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE acp_turn_checkpoints
             SET native_session_id = ?1
             WHERE session_id = ?2 AND (native_session_id IS NULL OR native_session_id = '')",
            params![native_session_id, session_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Load persisted checkpoints for a local session across restarts (matched by
/// `(native_session_id, directory)` or `(session_id, directory)`).
pub(crate) fn load_persisted(
    db: &Database,
    session_id: &str,
    native_session_id: Option<&str>,
    directory: &Path,
) -> Vec<PersistedCheckpoint> {
    let dir_key = canonical_dir_key(directory);
    let native = native_session_id.map(str::trim).filter(|s| !s.is_empty());
    db.with_connection(|conn| {
        let mut rows_out = Vec::new();
        let parse_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<PersistedCheckpoint> {
            let turn_id: String = row.get(0)?;
            let prompt_preview: String = row.get(1)?;
            let before_tree_oid: String = row.get(2)?;
            let after_tree_oid: Option<String> = row.get(3)?;
            let changed_json: String = row.get(4)?;
            let external_json: String = row.get(5)?;
            let created_at: i64 = row.get(6)?;
            let changed_paths: Vec<String> = serde_json::from_str(&changed_json).unwrap_or_default();
            let external_before_turn: Vec<String> = serde_json::from_str(&external_json).unwrap_or_default();
            Ok(PersistedCheckpoint {
                turn_id,
                prompt_preview,
                created_at_ms: u64::try_from(created_at).unwrap_or(0),
                before_tree_oid,
                after_tree_oid,
                changed_paths,
                external_before_turn,
            })
        };

        if let Some(native_id) = native {
            let mut stmt = conn
                .prepare(
                    "SELECT turn_id, prompt_preview, before_tree_oid, after_tree_oid,
                            changed_paths_json, external_before_json, created_at
                     FROM acp_turn_checkpoints
                     WHERE (native_session_id = ?1 OR session_id = ?2) AND directory = ?3
                     ORDER BY created_at ASC, id ASC",
                )
                .map_err(|e| e.to_string())?;
            let iter = stmt
                .query_map(params![native_id, session_id, dir_key], parse_row)
                .map_err(|e| e.to_string())?;
            for item in iter.flatten() {
                rows_out.push(item);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT turn_id, prompt_preview, before_tree_oid, after_tree_oid,
                            changed_paths_json, external_before_json, created_at
                     FROM acp_turn_checkpoints
                     WHERE session_id = ?1 AND directory = ?2
                     ORDER BY created_at ASC, id ASC",
                )
                .map_err(|e| e.to_string())?;
            let iter = stmt
                .query_map(params![session_id, dir_key], parse_row)
                .map_err(|e| e.to_string())?;
            for item in iter.flatten() {
                rows_out.push(item);
            }
        }

        // Deduplicate by turn_id keeping the latest row in chronological order, capped at MAX_CHECKPOINTS.
        let mut deduped: Vec<PersistedCheckpoint> = Vec::with_capacity(rows_out.len());
        for row in rows_out {
            if let Some(pos) = deduped.iter().position(|existing| existing.turn_id == row.turn_id) {
                deduped.remove(pos);
            }
            deduped.push(row);
        }
        if deduped.len() > MAX_CHECKPOINTS {
            let excess = deduped.len() - MAX_CHECKPOINTS;
            deduped.drain(0..excess);
        }
        Ok(deduped)
    })
    .unwrap_or_default()
}

/// Fallback full-tree regular-file listing used ONLY for unborn repos (no `HEAD` commit yet).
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
        if kind != "blob" || !is_regular_blob_mode(mode) || !git_status::is_oid(oid) {
            continue;
        }
        let normalized = path.replace('\\', "/");
        if within_session_prefix(&normalized, prefix) {
            blobs.insert(normalized, oid.to_owned());
        }
    }
    Ok(blobs)
}

/// Current regular-file blob OID on disk (None if missing/symlink/non-file).
fn current_file_oid(root: &Path, repo_rel: &str) -> Option<String> {
    let abs = root.join(repo_rel);
    match std::fs::symlink_metadata(&abs) {
        Ok(meta) if meta.file_type().is_file() && !meta.file_type().is_symlink() => {
            git_status::hash_paths(root, &[repo_rel.to_owned()])
                .ok()
                .and_then(|mut ids| ids.pop())
        }
        _ => None,
    }
}

impl CheckpointStore {
    pub(crate) fn hydrate_from_persisted(&mut self, rows: Vec<PersistedCheckpoint>) {
        self.hydrated = true;
        if !self.entries.is_empty() || rows.is_empty() {
            return;
        }
        let mut latest_after: Option<String> = None;
        for row in rows {
            if let Some(after) = &row.after_tree_oid {
                latest_after = Some(after.clone());
            } else if latest_after.is_none() {
                latest_after = Some(row.before_tree_oid.clone());
            }
            self.entries.push_back(TurnCheckpoint {
                turn_id: row.turn_id,
                prompt_preview: row.prompt_preview,
                created_at_ms: row.created_at_ms,
                before_tree_oid: row.before_tree_oid,
                after_tree_oid: row.after_tree_oid,
                turn_changed_paths: row.changed_paths,
                external_before_turn: row.external_before_turn.into_iter().collect(),
            });
        }
        while self.entries.len() > MAX_CHECKPOINTS {
            self.entries.pop_front();
        }
        self.known_after_tree_oid = latest_after;
        self.known_after_overrides.clear();
    }

    pub(crate) fn is_hydrated(&self) -> bool {
        self.hydrated
    }

    /// Maximum numeric suffix across hydrated/live `turn-<n>` checkpoint ids so
    /// a restarted session advances `Session::seq` past prior turn ids.
    pub(crate) fn max_turn_seq(&self) -> u64 {
        self.entries
            .iter()
            .filter_map(|entry| entry.turn_id.strip_prefix("turn-")?.parse::<u64>().ok())
            .max()
            .unwrap_or(0)
    }

    pub(crate) fn has_turn_id(&self, turn_id: &str) -> bool {
        self.entries.iter().any(|entry| entry.turn_id == turn_id)
    }

    pub(crate) fn capture_before_turn(
        &mut self,
        directory: &Path,
        turn_id: &str,
        prompt_text: &str,
    ) -> Option<PersistedCheckpoint> {
        let Ok(root) = local_git_root(directory) else {
            return None;
        };
        let prefix = session_prefix(&root, directory)?;
        let Ok(before_tree_oid) = capture_tree_snapshot_fast(&root) else {
            return None;
        };
        let mut external_before_turn: HashSet<String> = match &self.known_after_tree_oid {
            Some(previous_after) if git_tree_exists(&root, previous_after) => {
                diff_tree_paths(&root, previous_after, &before_tree_oid, &prefix)
                    .unwrap_or_default()
                    .into_iter()
                    .collect()
            }
            _ => HashSet::new(),
        };
        // Reconcile any incremental overrides recorded by partial reverts/undos since `known_after_tree_oid`.
        for (path, expected_oid) in &self.known_after_overrides {
            if !within_session_prefix(path, &prefix) {
                continue;
            }
            let actual_oid = ls_tree_single_blob(&root, &before_tree_oid, path).ok().flatten();
            if actual_oid == *expected_oid {
                external_before_turn.remove(path);
            } else {
                external_before_turn.insert(path.clone());
            }
        }
        let preview_raw = prompt_text.lines().next().unwrap_or_default().trim();
        let (prompt_preview, _) = timeline::cap(preview_raw, MAX_PROMPT_PREVIEW_CHARS);
        let created_at_ms = now_ms();
        let mut external_sorted: Vec<String> = external_before_turn.iter().cloned().collect();
        external_sorted.sort();
        let persisted = PersistedCheckpoint {
            turn_id: turn_id.to_owned(),
            prompt_preview: prompt_preview.clone(),
            created_at_ms,
            before_tree_oid: before_tree_oid.clone(),
            after_tree_oid: None,
            changed_paths: Vec::new(),
            external_before_turn: external_sorted,
        };
        let next_entry = TurnCheckpoint {
            turn_id: turn_id.to_owned(),
            prompt_preview,
            created_at_ms,
            before_tree_oid,
            after_tree_oid: None,
            turn_changed_paths: Vec::new(),
            external_before_turn,
        };
        if let Some(existing_pos) = self.entries.iter().position(|e| e.turn_id == turn_id) {
            self.entries.remove(existing_pos);
        }
        self.entries.push_back(next_entry);
        while self.entries.len() > MAX_CHECKPOINTS {
            self.entries.pop_front();
        }
        Some(persisted)
    }

    pub(crate) fn record_after_turn(
        &mut self,
        directory: &Path,
        turn_id: &str,
    ) -> Option<(String, Vec<String>)> {
        let Ok(root) = local_git_root(directory) else {
            return None;
        };
        let prefix = session_prefix(&root, directory)?;
        let Ok(after_tree_oid) = capture_tree_snapshot_fast(&root) else {
            return None;
        };
        let mut changed_out = Vec::new();
        if let Some(entry) = self.entries.iter_mut().rev().find(|item| item.turn_id == turn_id) {
            let mut changed = diff_tree_paths(&root, &entry.before_tree_oid, &after_tree_oid, &prefix)
                .unwrap_or_default();
            changed.truncate(MAX_SUMMARY_PATHS);
            entry.after_tree_oid = Some(after_tree_oid.clone());
            entry.turn_changed_paths = changed.clone();
            changed_out = changed;
        }
        self.known_after_tree_oid = Some(after_tree_oid.clone());
        self.known_after_overrides.clear();
        Some((after_tree_oid, changed_out))
    }

    /// Read-only live diff of `before_tree_oid` against the current worktree
    /// without writing any Git objects into `.git/objects`.
    fn live_changed_paths_read_only(
        root: &Path,
        prefix: &str,
        before_tree_oid: &str,
        head_tree: Option<&str>,
        dirty_overlay: &HashMap<String, Option<String>>,
    ) -> Vec<String> {
        if !git_tree_exists(root, before_tree_oid) {
            return Vec::new();
        }
        let mut changed = Vec::new();
        if let Some(head_oid) = head_tree {
            let Ok(before_vs_head) = diff_tree_raw(root, before_tree_oid, head_oid, prefix) else {
                return Vec::new();
            };
            let mut candidates: HashSet<&str> = HashSet::new();
            candidates.extend(before_vs_head.keys().map(String::as_str));
            candidates.extend(dirty_overlay.keys().map(String::as_str));
            for path in candidates {
                let head_blob = if let Some((_, hb)) = before_vs_head.get(path) {
                    hb.clone()
                } else {
                    ls_tree_single_blob(root, head_oid, path).ok().flatten()
                };
                let before_oid = match before_vs_head.get(path) {
                    Some((b_oid, _)) => b_oid.clone(),
                    None => head_blob.clone(),
                };
                let current_oid = match dirty_overlay.get(path) {
                    Some(c_oid) => c_oid.clone(),
                    None => head_blob,
                };
                if before_oid != current_oid {
                    changed.push(path.to_owned());
                }
            }
        } else {
            let Ok(before_blobs) = ls_tree_blobs(root, before_tree_oid, prefix) else {
                return Vec::new();
            };
            let mut candidates: HashSet<&str> = HashSet::new();
            candidates.extend(before_blobs.keys().map(String::as_str));
            candidates.extend(dirty_overlay.keys().map(String::as_str));
            for path in candidates {
                let before_oid = before_blobs.get(path).cloned();
                let current_oid = dirty_overlay.get(path).cloned().flatten();
                if before_oid != current_oid {
                    changed.push(path.to_owned());
                }
            }
        }
        changed.sort();
        changed.truncate(MAX_SUMMARY_PATHS);
        changed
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
        // Only unfinished turns (`after_tree_oid.is_none()`) need a live read-only diff;
        // finished turns keep their recorded `turn_changed_paths` (including empty for zero-edit turns).
        let has_unfinished = self.entries.iter().any(|entry| entry.after_tree_oid.is_none());
        let (head_tree, dirty_overlay) = if has_unfinished {
            let head = git_cmd(&root, &["rev-parse", "--verify", "HEAD^{tree}"], None)
                .ok()
                .filter(|(ok, _)| *ok)
                .map(|(_, out)| String::from_utf8_lossy(&out).trim().to_owned())
                .filter(|oid| git_status::is_oid(oid));
            let overlay = dirty_worktree_overlay(&root, &prefix).ok();
            (head, overlay)
        } else {
            (None, None)
        };
        let items = self
            .entries
            .iter()
            .map(|entry| {
                let paths = if entry.after_tree_oid.is_some() {
                    entry.turn_changed_paths.clone()
                } else if let Some(overlay) = &dirty_overlay {
                    Self::live_changed_paths_read_only(
                        &root,
                        &prefix,
                        &entry.before_tree_oid,
                        head_tree.as_deref(),
                        overlay,
                    )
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

        // Validate that the persisted/stored Git tree object was not pruned by `git gc`.
        if !git_tree_exists(&root, &target.before_tree_oid) {
            return Err("该轮次的 Git 快照对象已被仓库 GC 回收，无法执行代码回退".to_string());
        }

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

        // Collect files externally touched between any subsequent turns since `target_index`.
        let mut external_between: HashSet<&str> = HashSet::new();
        for later in self.entries.iter().skip(target_index + 1) {
            for path in &later.external_before_turn {
                external_between.insert(path.as_str());
            }
        }

        let mut files = Vec::new();
        let mut restore_oids = HashMap::new();

        // Fast single-path path: zero repo-wide diff needed.
        if let Some(only_path) = filter_path.as_deref() {
            let before_oid = ls_tree_single_blob(&root, &target.before_tree_oid, only_path)
                .map_err(|_| "无法读取目标快照对象".to_string())?;
            let current_oid = current_file_oid(&root, only_path);
            if before_oid != current_oid {
                let known_oid = if let Some(overridden) = self.known_after_overrides.get(only_path) {
                    Some(overridden.clone())
                } else if let Some(known_tree) = &self.known_after_tree_oid {
                    if git_tree_exists(&root, known_tree) {
                        Some(ls_tree_single_blob(&root, known_tree, only_path).ok().flatten())
                    } else {
                        None
                    }
                } else {
                    None
                };
                let modified_since_turn = known_oid.is_some_and(|known| current_oid != known);
                let external_modified = modified_since_turn || external_between.contains(only_path);
                match before_oid {
                    Some(old_oid) => {
                        files.push(AcpRevertFilePlan {
                            path: only_path.to_owned(),
                            action: "restore",
                            external_modified,
                        });
                        restore_oids.insert(only_path.to_owned(), old_oid);
                    }
                    None => {
                        files.push(AcpRevertFilePlan {
                            path: only_path.to_owned(),
                            action: "delete",
                            external_modified,
                        });
                    }
                }
            }
            let has_external_conflicts = files.iter().any(|item| item.external_modified);
            let preview = AcpRevertPreview {
                turn_id: turn_id.to_owned(),
                path: filter_path,
                files,
                has_external_conflicts,
            };
            return Ok((root, canonical_dir, preview, restore_oids));
        }

        // Whole-turn plan: compare `before_tree_oid` vs current worktree in O(changed_files).
        let head_tree = git_cmd(&root, &["rev-parse", "--verify", "HEAD^{tree}"], None)
            .ok()
            .filter(|(ok, _)| *ok)
            .map(|(_, out)| String::from_utf8_lossy(&out).trim().to_owned())
            .filter(|oid| git_status::is_oid(oid));

        let known_tree_valid = self
            .known_after_tree_oid
            .as_deref()
            .filter(|oid| git_tree_exists(&root, oid));

        if let Some(head_oid) = head_tree.as_deref() {
            let before_vs_head = diff_tree_raw(&root, &target.before_tree_oid, head_oid, &prefix)
                .map_err(|_| "无法比对快照与仓库基线".to_string())?;
            let dirty_overlay = dirty_worktree_overlay(&root, &prefix)
                .map_err(|_| "无法读取当前工作区状态".to_string())?;
            let known_vs_head =
                known_tree_valid.map(|kt| diff_tree_raw(&root, kt, head_oid, &prefix).unwrap_or_default());

            let mut candidate_paths: HashSet<String> = HashSet::new();
            candidate_paths.extend(before_vs_head.keys().cloned());
            candidate_paths.extend(dirty_overlay.keys().cloned());

            for path in candidate_paths {
                let head_blob = if let Some((_, hb)) = before_vs_head.get(&path) {
                    hb.clone()
                } else {
                    ls_tree_single_blob(&root, head_oid, &path).ok().flatten()
                };
                let before_oid = match before_vs_head.get(&path) {
                    Some((b_oid, _)) => b_oid.clone(),
                    None => head_blob.clone(),
                };
                let current_oid = match dirty_overlay.get(&path) {
                    Some(c_oid) => c_oid.clone(),
                    None => head_blob.clone(),
                };
                if before_oid == current_oid {
                    continue;
                }
                let known_oid = if let Some(overridden) = self.known_after_overrides.get(&path) {
                    Some(overridden.clone())
                } else {
                    known_vs_head.as_ref().map(|kmap| match kmap.get(&path) {
                        Some((k_oid, _)) => k_oid.clone(),
                        None => head_blob.clone(),
                    })
                };
                let modified_since_turn = known_oid.is_some_and(|known| current_oid != known);
                let external_modified = modified_since_turn || external_between.contains(path.as_str());
                match before_oid {
                    Some(old_oid) => {
                        files.push(AcpRevertFilePlan {
                            path: path.clone(),
                            action: "restore",
                            external_modified,
                        });
                        restore_oids.insert(path, old_oid);
                    }
                    None => {
                        files.push(AcpRevertFilePlan {
                            path,
                            action: "delete",
                            external_modified,
                        });
                    }
                }
            }
        } else {
            // Unborn repository (no HEAD commit yet): fall back to bounded ls-tree.
            let before_blobs = ls_tree_blobs(&root, &target.before_tree_oid, &prefix)
                .map_err(|_| "无法读取快照内容".to_string())?;
            let dirty_overlay = dirty_worktree_overlay(&root, &prefix)
                .map_err(|_| "无法读取当前工作区状态".to_string())?;
            let known_blobs = known_tree_valid
                .and_then(|kt| ls_tree_blobs(&root, kt, &prefix).ok());

            let mut candidate_paths: HashSet<String> = HashSet::new();
            candidate_paths.extend(before_blobs.keys().cloned());
            candidate_paths.extend(dirty_overlay.keys().cloned());

            for path in candidate_paths {
                let before_oid = before_blobs.get(&path).cloned();
                let current_oid = dirty_overlay.get(&path).cloned().flatten();
                if before_oid == current_oid {
                    continue;
                }
                let known_oid = if let Some(overridden) = self.known_after_overrides.get(&path) {
                    Some(overridden.clone())
                } else {
                    known_blobs.as_ref().map(|kb| kb.get(&path).cloned())
                };
                let modified_since_turn = known_oid.is_some_and(|known| current_oid != known);
                let external_modified = modified_since_turn || external_between.contains(path.as_str());
                match before_oid {
                    Some(old_oid) => {
                        files.push(AcpRevertFilePlan {
                            path: path.clone(),
                            action: "restore",
                            external_modified,
                        });
                        restore_oids.insert(path, old_oid);
                    }
                    None => {
                        files.push(AcpRevertFilePlan {
                            path,
                            action: "delete",
                            external_modified,
                        });
                    }
                }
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

        // Selectively record overrides only for the paths actually restored or deleted so
        // manual/external edits on other files keep their conflict warnings.
        if self.known_after_tree_oid.is_some() {
            for path in &restored {
                if let Some(oid) = restore_oids.get(path) {
                    self.known_after_overrides.insert(path.clone(), Some(oid.clone()));
                }
            }
            for path in &deleted {
                self.known_after_overrides.insert(path.clone(), None);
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
    /// checkpoint, `all`: the earliest one still kept, `worktree`: HEAD vs disk).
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
        let (repo_rel, abs) = locate_review_path(&root, directory, &canonical_dir, &prefix, raw_path, relative)?;
        let base_oid = match scope {
            "turn" => {
                let checkpoint = self.entries.back().ok_or("no_checkpoint")?;
                if !git_tree_exists(&root, &checkpoint.before_tree_oid) {
                    return Err("checkpoint_gc");
                }
                ls_tree_single_blob(&root, &checkpoint.before_tree_oid, &repo_rel)?
            }
            "all" => {
                let checkpoint = self.entries.front().ok_or("no_checkpoint")?;
                if !git_tree_exists(&root, &checkpoint.before_tree_oid) {
                    return Err("checkpoint_gc");
                }
                ls_tree_single_blob(&root, &checkpoint.before_tree_oid, &repo_rel)?
            }
            "worktree" => {
                let mut oid = ls_tree_single_blob(&root, "HEAD", &repo_rel).unwrap_or(None);
                if oid.is_none() {
                    let wt = super::worktree_diff::local_worktree_changes(directory);
                    if let Some(old_path) = wt
                        .files
                        .iter()
                        .find(|entry| entry.path == repo_rel)
                        .and_then(|entry| entry.old_path.as_deref())
                    {
                        oid = ls_tree_single_blob(&root, "HEAD", old_path).unwrap_or(None);
                    }
                }
                oid
            }
            _ => return Err("unsupported_scope"),
        };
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
            if self.known_after_tree_oid.is_some() {
                self.known_after_overrides.insert(path.clone(), None);
            }
        } else {
            safe_fs::write_bytes_atomic(&abs, &next)?;
            if self.known_after_tree_oid.is_some() {
                if let Ok(oids) = git_status::hash_paths(&loaded.root, std::slice::from_ref(&path)) {
                    if let Some(oid) = oids.into_iter().next() {
                        self.known_after_overrides.insert(path.clone(), Some(oid));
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
                    if self.known_after_tree_oid.is_some() {
                        self.known_after_overrides.insert(file.path.clone(), None);
                    }
                }
            }
            paths.push(file.path.clone());
        }
        if self.known_after_tree_oid.is_some() {
            if let Ok(oids) = git_status::hash_paths(&root, &written) {
                for (path, oid) in written.into_iter().zip(oids) {
                    self.known_after_overrides.insert(path, Some(oid));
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

enum PersistJob {
    BeforeTurn {
        session_id: String,
        native_session_id: Option<String>,
        directory: PathBuf,
        entry: PersistedCheckpoint,
    },
    AfterTurn {
        session_id: String,
        native_session_id: Option<String>,
        turn_id: String,
        after_tree_oid: String,
        changed_paths: Vec<String>,
    },
    BackfillNative {
        session_id: String,
        native_session_id: String,
    },
}

struct PersistWorker {
    queue: std::sync::Mutex<VecDeque<PersistJob>>,
    wake: std::sync::Condvar,
}

static PERSIST_WORKER: std::sync::OnceLock<std::sync::Arc<PersistWorker>> = std::sync::OnceLock::new();

fn enqueue_persist(job: PersistJob) {
    if super::APP.get().is_none() {
        return;
    }
    let worker = PERSIST_WORKER.get_or_init(|| {
        let state = std::sync::Arc::new(PersistWorker {
            queue: std::sync::Mutex::new(VecDeque::new()),
            wake: std::sync::Condvar::new(),
        });
        let bg = std::sync::Arc::clone(&state);
        let _ = std::thread::Builder::new()
            .name("acp-checkpoint-db".into())
            .spawn(move || loop {
                let job = {
                    let mut q = guard(&bg.queue);
                    while q.is_empty() {
                        q = bg.wake.wait(q).unwrap_or_else(|e| e.into_inner());
                    }
                    q.pop_front()
                };
                let Some(job) = job else { continue };
                let Some(app) = super::APP.get() else { continue };
                let Some(db) = crate::commands::app_database(app) else { continue };
                match job {
                    PersistJob::BeforeTurn {
                        session_id,
                        native_session_id,
                        directory,
                        entry,
                    } => {
                        let _ = persist_before_turn(&db, &session_id, native_session_id.as_deref(), &directory, &entry);
                    }
                    PersistJob::AfterTurn {
                        session_id,
                        native_session_id,
                        turn_id,
                        after_tree_oid,
                        changed_paths,
                    } => {
                        let _ = persist_after_turn(
                            &db,
                            &session_id,
                            native_session_id.as_deref(),
                            &turn_id,
                            &after_tree_oid,
                            &changed_paths,
                        );
                    }
                    PersistJob::BackfillNative {
                        session_id,
                        native_session_id,
                    } => {
                        let _ = backfill_native_session_id(&db, &session_id, &native_session_id);
                    }
                }
            });
        state
    });
    let mut q = guard(&worker.queue);
    if q.len() >= 256 {
        q.pop_front();
    }
    q.push_back(job);
    worker.wake.notify_one();
}

impl Session {
    /// Wait for any in-flight background `record_after_turn` capture to finish
    /// before reading or mutating `self.checkpoints`.
    pub(super) fn join_pending_checkpoint_worker(&self) {
        let handle = guard(&self.checkpoint_after_worker).take();
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }

    /// Advance `self.seq` past any hydrated `turn-<n>` checkpoint ids so new
    /// prompts in a resumed session can never collide with pre-restart turns.
    pub(super) fn advance_seq_past_hydrated_checkpoints(&self) {
        let max_turn = guard(&self.checkpoints).max_turn_seq();
        if max_turn > 0 {
            self.seq.fetch_max(max_turn, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub(super) fn has_checkpoint_turn_id(&self, turn_id: &str) -> bool {
        guard(&self.checkpoints).has_turn_id(turn_id)
    }

    /// Hydrate persisted checkpoints from SQLite once for a restored local session.
    pub(super) fn hydrate_checkpoints_if_needed(&self) {
        if self.target() != TargetKind::Local {
            return;
        }
        if guard(&self.checkpoints).is_hydrated() {
            return;
        }
        let Some(app) = super::APP.get() else {
            return;
        };
        let Some(db) = crate::commands::app_database(app) else {
            return;
        };
        let native = guard(&self.native_session_id)
            .clone()
            .or_else(|| self.resume_target.clone());
        let rows = load_persisted(&db, &self.id, native.as_deref(), &self.directory);
        guard(&self.checkpoints).hydrate_from_persisted(rows);
        self.advance_seq_past_hydrated_checkpoints();
    }

    /// Called when `native_session_id` becomes known: hydrate persisted rows for
    /// resumed sessions and backfill `native_session_id` onto any earlier rows.
    pub(super) fn on_native_session_bound_checkpoints(&self, native_id: &str) {
        if self.target() != TargetKind::Local || native_id.trim().is_empty() {
            return;
        }
        if let Some(app) = super::APP.get() {
            if let Some(db) = crate::commands::app_database(app) {
                let rows = load_persisted(&db, &self.id, Some(native_id), &self.directory);
                guard(&self.checkpoints).hydrate_from_persisted(rows);
                self.advance_seq_past_hydrated_checkpoints();
            }
        }
        enqueue_persist(PersistJob::BackfillNative {
            session_id: self.id.clone(),
            native_session_id: native_id.to_owned(),
        });
    }

    pub(super) fn capture_checkpoint_before_turn(&self, turn_id: &str, prompt_text: &str) {
        if self.target() != TargetKind::Local {
            return;
        }
        self.join_pending_checkpoint_worker();
        self.hydrate_checkpoints_if_needed();
        let persisted = guard(&self.checkpoints).capture_before_turn(&self.directory, turn_id, prompt_text);
        if let Some(entry) = persisted {
            let native_session_id = guard(&self.native_session_id)
                .clone()
                .or_else(|| self.resume_target.clone());
            enqueue_persist(PersistJob::BeforeTurn {
                session_id: self.id.clone(),
                native_session_id,
                directory: self.directory.clone(),
                entry,
            });
        }
    }

    pub(super) fn record_checkpoint_after_turn(self: &std::sync::Arc<Self>, turn_id: &str) {
        if self.target() != TargetKind::Local {
            return;
        }
        // The previous capture is waited for on the new worker: the caller is the
        // protocol reader, possibly inside this session's publication order.
        let previous = guard(&self.checkpoint_after_worker).take();
        let session = std::sync::Arc::clone(self);
        let turn_id = turn_id.to_owned();
        if let Ok(handle) = std::thread::Builder::new()
            .name("acp-checkpoint-after".into())
            .spawn(move || {
                if let Some(previous) = previous {
                    let _ = previous.join();
                }
                let recorded = guard(&session.checkpoints).record_after_turn(&session.directory, &turn_id);
                if let Some((after_tree_oid, changed_paths)) = recorded {
                    let native_session_id = guard(&session.native_session_id)
                        .clone()
                        .or_else(|| session.resume_target.clone());
                    enqueue_persist(PersistJob::AfterTurn {
                        session_id: session.id.clone(),
                        native_session_id,
                        turn_id,
                        after_tree_oid,
                        changed_paths,
                    });
                }
            })
        {
            *guard(&self.checkpoint_after_worker) = Some(handle);
        }
    }

    pub(super) fn checkpoints(&self) -> AcpCheckpointList {
        match self.target() {
            TargetKind::Local => {
                self.join_pending_checkpoint_worker();
                self.hydrate_checkpoints_if_needed();
                guard(&self.checkpoints).list_local(&self.directory)
            }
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
            TargetKind::Local => {
                self.join_pending_checkpoint_worker();
                self.hydrate_checkpoints_if_needed();
                guard(&self.checkpoints).preview_local(&self.directory, turn_id, path)
            }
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
        self.join_pending_checkpoint_worker();
        self.hydrate_checkpoints_if_needed();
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
        self.join_pending_checkpoint_worker();
        self.hydrate_checkpoints_if_needed();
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
        assert_eq!(store.review_local(repo.path(), "invalid_scope", "a.txt").reason, Some("unsupported_scope"));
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

    #[test]
    fn persisted_checkpoints_survive_restart_and_report_gc_missing_objects_gracefully() {
        let repo = init_repo();
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");

        // Session 1 runs 2 turns and persists compact tree checkpoints to SQLite v44.
        let mut store1 = CheckpointStore::default();
        let p1 = store1.capture_before_turn(repo.path(), "turn-1", "first edit").unwrap();
        persist_before_turn(&db, "sess-old", Some("native-42"), repo.path(), &p1).unwrap();
        write(repo.path(), "a.txt", "turn-1-content\n");
        let (after1, changed1) = store1.record_after_turn(repo.path(), "turn-1").unwrap();
        persist_after_turn(&db, "sess-old", Some("native-42"), "turn-1", &after1, &changed1).unwrap();

        let p2 = store1.capture_before_turn(repo.path(), "turn-2", "second edit").unwrap();
        persist_before_turn(&db, "sess-old", Some("native-42"), repo.path(), &p2).unwrap();
        write(repo.path(), "a.txt", "turn-2-content\n");
        write(repo.path(), "new_file.txt", "added\n");
        let (after2, changed2) = store1.record_after_turn(repo.path(), "turn-2").unwrap();
        persist_after_turn(&db, "sess-old", Some("native-42"), "turn-2", &after2, &changed2).unwrap();
        drop(store1);

        // Simulate external edit while app was closed.
        write(repo.path(), "b.txt", "edited-offline\n");

        // Session 2 after restart has a new session_id but resumes native-42 in the same directory.
        let loaded = load_persisted(&db, "sess-new", Some("native-42"), repo.path());
        assert_eq!(loaded.len(), 2);
        let mut store2 = CheckpointStore::default();
        store2.hydrate_from_persisted(loaded);

        let list = store2.list_local(repo.path());
        assert!(list.available);
        assert_eq!(list.items.len(), 2);
        assert_eq!(list.items[0].turn_id, "turn-1");
        assert_eq!(list.items[1].turn_id, "turn-2");

        // External edit on b.txt is detected even across restart!
        let preview = store2.preview_local(repo.path(), "turn-1", None).unwrap();
        assert!(preview.has_external_conflicts);
        let b_plan = preview.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert!(b_plan.external_modified);

        // Reverting to turn-2 restores a.txt to turn-1-content and deletes new_file.txt.
        let reverted = store2.revert_local(repo.path(), "turn-2", None).unwrap();
        assert!(reverted.restored.contains(&"a.txt".to_string()));
        assert!(reverted.deleted.contains(&"new_file.txt".to_string()));
        assert_eq!(read(repo.path(), "a.txt"), "turn-1-content\n");
        assert!(!repo.path().join("new_file.txt").exists());

        // Simulate Git GC pruning the dangling tree object from the object store.
        let mut gc_store = CheckpointStore::default();
        gc_store.hydrate_from_persisted(vec![PersistedCheckpoint {
            turn_id: "turn-gc".into(),
            prompt_preview: "pruned".into(),
            created_at_ms: 1,
            before_tree_oid: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into(),
            after_tree_oid: None,
            changed_paths: vec!["a.txt".into()],
            external_before_turn: Vec::new(),
        }]);
        let gc_err = gc_store.preview_local(repo.path(), "turn-gc", None).unwrap_err();
        assert!(gc_err.contains("GC"), "expected GC explanation, got: {gc_err}");
        let gc_review = gc_store.review_local(repo.path(), "turn", "a.txt");
        assert!(!gc_review.available);
        assert_eq!(gc_review.reason, Some("checkpoint_gc"));
    }

    #[test]
    fn worktree_scope_hunk_review_reverts_guards_conflicts_and_undoes_without_checkpoints() {
        let repo = init_repo();
        write(repo.path(), "m.txt", "1\n2\n3\n4\n5\n");
        git(repo.path(), &["add", "m.txt"]);
        git(repo.path(), &["commit", "-m", "add m"]);

        // External edits with ZERO checkpoints recorded.
        write(repo.path(), "m.txt", "ONE\n2\n3\n4\nFIVE\n");
        write(repo.path(), "untracked.txt", "brand new\n");
        let mut store = CheckpointStore::default();

        let review = store.review_local(repo.path(), "worktree", "m.txt");
        assert!(review.available, "{review:?}");
        assert_eq!(review.base_text.as_deref(), Some("1\n2\n3\n4\n5\n"));
        assert_eq!(review.current_text.as_deref(), Some("ONE\n2\n3\n4\nFIVE\n"));

        // Revert only the second hunk (line 5) back to HEAD.
        let reverted = store
            .revert_hunk_local(repo.path(), "worktree", &review.path, &review.base_ref, &review.current_hash, hunk(5, 1, 5, 1))
            .unwrap();
        assert_eq!(reverted.status, "reverted");
        assert_eq!(read(repo.path(), "m.txt"), "ONE\n2\n3\n4\n5\n");

        // Stale hash conflict guard rejects without overwriting.
        let conflict = store
            .revert_hunk_local(repo.path(), "worktree", &review.path, &review.base_ref, &review.current_hash, hunk(1, 1, 1, 1))
            .unwrap();
        assert_eq!(conflict.status, "conflict");
        assert_eq!(conflict.reason, Some("file_changed"));
        assert_eq!(read(repo.path(), "m.txt"), "ONE\n2\n3\n4\n5\n");

        // Undo restores the reverted worktree hunk.
        let undone = store.undo_local(repo.path(), reverted.undo_id.as_deref().unwrap()).unwrap();
        assert_eq!(undone.status, "restored");
        assert_eq!(read(repo.path(), "m.txt"), "ONE\n2\n3\n4\nFIVE\n");

        // Untracked file hunk revert removes the file when its only hunk is rejected.
        let untracked_review = store.review_local(repo.path(), "worktree", "untracked.txt");
        assert!(untracked_review.available);
        assert_eq!(untracked_review.base_ref, ABSENT);
        let removed = store
            .revert_hunk_local(
                repo.path(),
                "worktree",
                &untracked_review.path,
                &untracked_review.base_ref,
                &untracked_review.current_hash,
                hunk(1, 0, 1, 1),
            )
            .unwrap();
        assert_eq!(removed.status, "reverted");
        assert!(!repo.path().join("untracked.txt").exists());
    }

    #[test]
    fn list_local_is_read_only_and_never_attributes_later_edits_to_zero_edit_turns() {
        let repo = init_repo();
        let mut store = CheckpointStore::default();

        // Turn 1: pure Q&A turn that modifies zero files.
        store.capture_before_turn(repo.path(), "turn-1", "explain architecture");
        store.record_after_turn(repo.path(), "turn-1");

        // Turn 2: modifies a.txt and is still in progress (unfinished).
        store.capture_before_turn(repo.path(), "turn-2", "edit a.txt");
        write(repo.path(), "a.txt", "dirty-in-progress\n");

        let count_git_objects = |root: &Path| -> usize {
            let objects_dir = root.join(".git/objects");
            let mut count = 0usize;
            if let Ok(entries) = std::fs::read_dir(&objects_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        if let Ok(sub) = std::fs::read_dir(path) {
                            count += sub.flatten().count();
                        }
                    }
                }
            }
            count
        };

        let objects_before = count_git_objects(repo.path());
        let list = store.list_local(repo.path());
        let objects_after = count_git_objects(repo.path());
        assert_eq!(objects_after, objects_before, "list_local must not write any new objects to .git/objects");

        assert!(list.available);
        assert_eq!(list.items.len(), 2);
        // Finished zero-edit turn-1 must stay at 0 changed files!
        assert_eq!(list.items[0].turn_id, "turn-1");
        assert_eq!(list.items[0].changed_files, 0);
        assert!(list.items[0].paths.is_empty());
        // Unfinished turn-2 accurately reports live dirty file a.txt.
        assert_eq!(list.items[1].turn_id, "turn-2");
        assert_eq!(list.items[1].paths, vec!["a.txt".to_string()]);
    }

    #[test]
    fn resumed_session_advances_seq_past_hydrated_turns_and_avoids_turn_id_collision() {
        use crate::acp::tests::{pair, spec};
        let repo = init_repo();
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");

        // Simulate Session 1 persisting turn-1 and turn-8.
        let mut store1 = CheckpointStore::default();
        let p1 = store1.capture_before_turn(repo.path(), "turn-1", "first edit").unwrap();
        persist_before_turn(&db, "sess-1", Some("native-resume-99"), repo.path(), &p1).unwrap();
        write(repo.path(), "a.txt", "v1\n");
        let (after1, changed1) = store1.record_after_turn(repo.path(), "turn-1").unwrap();
        persist_after_turn(&db, "sess-1", Some("native-resume-99"), "turn-1", &after1, &changed1).unwrap();

        let p2 = store1.capture_before_turn(repo.path(), "turn-8", "second edit").unwrap();
        persist_before_turn(&db, "sess-1", Some("native-resume-99"), repo.path(), &p2).unwrap();
        write(repo.path(), "a.txt", "v2\n");
        let (after2, changed2) = store1.record_after_turn(repo.path(), "turn-8").unwrap();
        persist_after_turn(&db, "sess-1", Some("native-resume-99"), "turn-8", &after2, &changed2).unwrap();

        // Simulate restarted Session 2 hydrating from SQLite and running a new prompt.
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let prompt = agent.next_line();
            assert_eq!(prompt["method"], "session/prompt");
            agent.send(serde_json::json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }));
            agent.stay_connected();
        });
        let snap = crate::acp::open(spec(repo.path()), io).unwrap();
        {
            let session = crate::acp::lookup(&snap.id).unwrap();
            let loaded = load_persisted(&db, &snap.id, Some("native-resume-99"), repo.path());
            assert_eq!(loaded.len(), 2);
            guard(&session.checkpoints).hydrate_from_persisted(loaded);
            session.advance_seq_past_hydrated_checkpoints();
            assert!(session.seq.load(std::sync::atomic::Ordering::SeqCst) >= 8);
        }

        // Execute a real new turn in the resumed session.
        crate::acp::prompt(&snap.id, "third edit after restart").unwrap();
        crate::acp::wait_until_idle(&snap.id, std::time::Duration::from_secs(8)).unwrap();

        let list = crate::acp::checkpoints(&snap.id).unwrap();
        assert_eq!(list.items.len(), 3);
        let ids: Vec<&str> = list.items.iter().map(|i| i.turn_id.as_str()).collect();
        assert_eq!(ids[0], "turn-1");
        assert_eq!(ids[1], "turn-8");
        let new_num: u64 = ids[2].strip_prefix("turn-").unwrap().parse().unwrap();
        assert!(new_num > 8, "new turn_id {} must be > 8 to avoid pre-restart collision", ids[2]);

        // Persist the 3rd turn and verify a 3rd restart reloads all 3 without dropping earlier turns.
        {
            let session = crate::acp::lookup(&snap.id).unwrap();
            let entry = guard(&session.checkpoints).entries.back().unwrap().clone();
            persist_before_turn(
                &db,
                &snap.id,
                Some("native-resume-99"),
                repo.path(),
                &PersistedCheckpoint {
                    turn_id: entry.turn_id.clone(),
                    prompt_preview: entry.prompt_preview.clone(),
                    created_at_ms: entry.created_at_ms,
                    before_tree_oid: entry.before_tree_oid.clone(),
                    after_tree_oid: entry.after_tree_oid.clone(),
                    changed_paths: entry.turn_changed_paths.clone(),
                    external_before_turn: entry.external_before_turn.into_iter().collect(),
                },
            )
            .unwrap();
        }
        let reloaded = load_persisted(&db, "sess-3", Some("native-resume-99"), repo.path());
        assert_eq!(reloaded.len(), 3);
        assert_eq!(reloaded[0].turn_id, "turn-1");
        assert_eq!(reloaded[1].turn_id, "turn-8");
        assert_eq!(reloaded[2].turn_id, ids[2]);

        crate::acp::close(&snap.id).unwrap();
        worker.join().unwrap();
    }
}
