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

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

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

#[derive(Default)]
pub(crate) struct CheckpointStore {
    entries: VecDeque<TurnCheckpoint>,
    /// Latest known workspace blob state recorded at the end of the most recent
    /// finished turn (or right after a revert).
    known_after: Option<BTreeMap<String, String>>,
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
        let protected = safe_fs::protected_roots();
        let mut restored = Vec::new();
        let mut deleted = Vec::new();

        for item in &preview.files {
            if !plain_relative(&item.path) {
                return Err(format!("路径非法，已中止回退：{}", item.path));
            }
            let abs = root.join(&item.path);
            if safe_fs::is_protected(&abs, &protected) {
                return Err(safe_fs::PROTECTED_MESSAGE.into());
            }
            // Must resolve inside both the Git root and the session directory.
            match safe_fs::resolve_target(&canonical_dir, &abs, Expect::FileOrNew)? {
                Resolved::Inside(_) => {}
                Resolved::Outside(_) => {
                    return Err(format!("路径超出当前会话目录，已中止回退：{}", item.path));
                }
            }
            match safe_fs::resolve_target(&root, &abs, Expect::FileOrNew)? {
                Resolved::Inside(_) => {}
                Resolved::Outside(_) => {
                    return Err(format!("路径超出 Git 仓库目录，已中止回退：{}", item.path));
                }
            }
            match item.action {
                "restore" => {
                    let oid = restore_oids
                        .get(&item.path)
                        .ok_or_else(|| format!("缺少文件快照对象：{}", item.path))?;
                    let bytes = git_cat_blob(&root, oid)?;
                    safe_fs::write_bytes_atomic(&abs, &bytes)?;
                    restored.push(item.path.clone());
                }
                "delete" => {
                    safe_fs::remove_file_safe(&abs)?;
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

        Ok(AcpRevertResult {
            turn_id: turn_id.to_owned(),
            restored,
            deleted,
        })
    }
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

    pub(super) fn revert_checkpoint(&self, turn_id: &str, path: Option<&str>) -> Result<AcpRevertResult, String> {
        let result = match self.target() {
            TargetKind::Local => guard(&self.checkpoints).revert_local(&self.directory, turn_id, path)?,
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
}
