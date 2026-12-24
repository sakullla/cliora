//! Read-only Git worktree change list and file diff for ACP sessions (R3).
//!
//! Covers local Git worktrees (via `git_status` / bounded `git` child
//! processes, no shell, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`) and
//! verified SSH targets (via `TargetChannel::git_status` / `git_file_diff`).
//! Non-Git directories, unverified SSH sessions and HTTP/WebSocket endpoints
//! report an explicit unavailable reason and never read an unrelated local
//! directory.

use std::collections::HashMap;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::services::TargetKind;
use super::target::RemoteGitStatus;
use super::Session;
use crate::git_status;
use crate::safe_fs::{self, Expect, Resolved};

/// Maximum changed files returned in one worktree status response.
pub const MAX_WORKTREE_FILES: usize = 500;
/// Maximum bytes read from `HEAD` or working tree for a single file diff (512 KiB).
pub const MAX_DIFF_FILE_BYTES: usize = 512 * 1024;
/// Maximum stdout bytes accepted from `git status` / `git diff --numstat`.
const MAX_GIT_STATUS_BYTES: usize = 8 * 1024 * 1024;
/// Maximum wall time one read-only worktree `git` subprocess may run.
pub const GIT_DEADLINE: Duration = Duration::from_secs(5);

/// One changed file in the session's Git worktree.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpWorktreeChange {
    pub path: String,
    pub old_path: Option<String>,
    /// One of add, modify, delete, rename, copy or untracked.
    pub status: &'static str,
    pub staged: bool,
    pub unstaged: bool,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
}

/// Read-only real Git worktree status for one ACP session.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpWorktreeChanges {
    pub available: bool,
    /// Stable reason when unavailable: not_git_repo, ssh_unverified,
    /// endpoint_unsupported, git_missing or read_failed.
    pub reason: Option<&'static str>,
    pub branch: Option<String>,
    pub files: Vec<AcpWorktreeChange>,
    pub truncated: bool,
}

/// Old/new file content for one changed worktree path, compatible with `AcpDiff`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpWorktreeFileDiff {
    pub path: String,
    pub old_path: Option<String>,
    /// One of add, modify, delete, rename, copy or binary.
    pub change: &'static str,
    pub old_text: Option<String>,
    pub new_text: String,
    pub is_binary: bool,
    pub truncated: bool,
}

impl AcpWorktreeChanges {
    fn unavailable(reason: &'static str) -> Self {
        Self {
            available: false,
            reason: Some(reason),
            branch: None,
            files: Vec::new(),
            truncated: false,
        }
    }
}

/// Reject absolute paths, traversal segments, NUL bytes or control characters.
pub(crate) fn plain_relative(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.starts_with('\\') || path.len() > 4096 {
        return false;
    }
    if path.chars().any(char::is_control) {
        return false;
    }
    let normalized = path.replace('\\', "/");
    let mut has_normal = false;
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(_) => has_normal = true,
            _ => return false,
        }
    }
    has_normal
}

fn normalize_rel(path: &str) -> String {
    path.replace('\\', "/")
}

/// Run a read-only `git` command in `cwd` under `GIT_DEADLINE` and capture up to `max_bytes` of raw stdout.
fn run_git_bytes(cwd: &Path, args: &[&str], max_bytes: usize) -> Result<(bool, Vec<u8>, bool), &'static str> {
    let git = git_status::find_git().ok_or("git_missing")?;
    let mut child = crate::background_process::command(git)
        .arg("-C")
        .arg(git_status::git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "git_missing")?;
    let truncated = Arc::new(AtomicBool::new(false));
    let reader_truncated = Arc::clone(&truncated);
    let reader = child.stdout.take().map(|mut stdout| {
        std::thread::spawn(move || -> Result<Vec<u8>, ()> {
            let mut out = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(read) => {
                        let remaining = max_bytes.saturating_sub(out.len());
                        if read > remaining {
                            out.extend_from_slice(&buf[..remaining]);
                            reader_truncated.store(true, Ordering::Release);
                            break;
                        }
                        out.extend_from_slice(&buf[..read]);
                    }
                    Err(_) => return Err(()),
                }
            }
            Ok(out)
        })
    });

    let deadline = Instant::now() + GIT_DEADLINE;
    let status = loop {
        if truncated.load(Ordering::Acquire) {
            crate::background_process::terminate(&mut child);
            let out = match reader {
                Some(handle) => handle.join().map_err(|_| "read_failed")?.map_err(|_| "read_failed")?,
                None => Vec::new(),
            };
            return Ok((true, out, true));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                crate::background_process::terminate(&mut child);
                if let Some(handle) = reader {
                    let _ = handle.join();
                }
                return Err("read_failed");
            }
        }
    };
    let out = match reader {
        Some(handle) => handle.join().map_err(|_| "read_failed")?.map_err(|_| "read_failed")?,
        None => Vec::new(),
    };
    let was_truncated = truncated.load(Ordering::Acquire);
    Ok((status.success() || was_truncated, out, was_truncated))
}

/// Strip any Windows `\\?\` verbatim prefix that `canonicalize` may add so the
/// resulting path always passes `safe_fs::check_syntax`.
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = safe_fs::display(&path);
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    PathBuf::from(text)
}

/// Resolve the Git worktree root for a local directory without a Windows
/// `\\?\` verbatim prefix so downstream `safe_fs::resolve_target` /
/// `safe_fs::check_syntax` checks succeed cross-platform.
pub(crate) fn local_git_root(directory: &Path) -> Result<PathBuf, &'static str> {
    let (ok, output) = git_status::run_git(directory, &["rev-parse", "--show-toplevel"])?;
    if !ok {
        return Err("not_git_repo");
    }
    let text = output.trim();
    if text.is_empty() {
        return Err("not_git_repo");
    }
    let path = PathBuf::from(text);
    let canonical = std::fs::canonicalize(&path).unwrap_or(path);
    Ok(strip_verbatim_prefix(git_status::git_directory(&canonical)))
}

/// Parse `git diff --numstat -z` bytes into `path -> (additions, deletions)`.
fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, (Option<u64>, Option<u64>)> {
    let mut map = HashMap::new();
    let tokens: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut index = 0usize;
    while index < tokens.len() {
        let token = tokens[index];
        if token.is_empty() {
            index += 1;
            continue;
        }
        let Ok(text) = std::str::from_utf8(token) else {
            index += 1;
            continue;
        };
        let mut parts = text.splitn(3, '\t');
        let Some(added_str) = parts.next() else {
            index += 1;
            continue;
        };
        let Some(deleted_str) = parts.next() else {
            index += 1;
            continue;
        };
        let Some(path_part) = parts.next() else {
            index += 1;
            continue;
        };
        let additions = added_str.parse::<u64>().ok();
        let deletions = deleted_str.parse::<u64>().ok();
        if path_part.is_empty() {
            // Rename format under `-z`: "<add>\t<del>\t\0<old>\0<new>\0"
            if index + 2 < tokens.len() {
                if let Ok(new_path) = std::str::from_utf8(tokens[index + 2]) {
                    let normalized = normalize_rel(new_path);
                    if plain_relative(&normalized) {
                        map.insert(normalized, (additions, deletions));
                    }
                }
                index += 3;
                continue;
            }
            break;
        } else {
            let normalized = normalize_rel(path_part);
            if plain_relative(&normalized) {
                map.insert(normalized, (additions, deletions));
            }
            index += 1;
        }
    }
    map
}

/// Parse `git status --porcelain=v2 -z --branch --no-ahead-behind --untracked-files=all`.
fn parse_porcelain_v2_z(
    status_bytes: &[u8],
    numstat: &HashMap<String, (Option<u64>, Option<u64>)>,
    local_root: Option<&Path>,
) -> (Option<String>, Vec<AcpWorktreeChange>, bool) {
    let mut branch: Option<String> = None;
    let mut files = Vec::new();
    let mut truncated = false;
    let tokens: Vec<&[u8]> = status_bytes.split(|byte| *byte == 0).collect();
    let protected = local_root.map(|_| safe_fs::protected_roots());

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

        if let Some(rest) = entry.strip_prefix("# branch.head ") {
            let name = rest.trim();
            if !name.is_empty() && name != "(detached)" {
                branch = Some(name.to_owned());
            }
            index += 1;
            continue;
        }
        if entry.starts_with("# ") || entry.starts_with("! ") {
            index += 1;
            continue;
        }

        let parsed: Option<(String, Option<String>, &'static str, bool, bool)> = if entry.starts_with("1 ") {
            // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
            let mut fields = entry.splitn(9, ' ');
            let _tag = fields.next();
            let xy = fields.next().unwrap_or("..");
            let path = fields.nth(6).unwrap_or_default();
            let bytes = xy.as_bytes();
            let x = *bytes.first().unwrap_or(&b'.');
            let y = *bytes.get(1).unwrap_or(&b'.');
            let staged = x != b'.';
            let unstaged = y != b'.';
            let status = if x == b'D' || y == b'D' {
                "delete"
            } else if x == b'A' {
                "add"
            } else {
                "modify"
            };
            index += 1;
            Some((normalize_rel(path), None, status, staged, unstaged))
        } else if entry.starts_with("2 ") {
            // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>`
            let mut fields = entry.splitn(10, ' ');
            let _tag = fields.next();
            let xy = fields.next().unwrap_or("..");
            let path = fields.nth(7).unwrap_or_default();
            let orig_path = tokens
                .get(index + 1)
                .and_then(|raw| std::str::from_utf8(raw).ok())
                .map(normalize_rel)
                .filter(|p| plain_relative(p));
            let bytes = xy.as_bytes();
            let x = *bytes.first().unwrap_or(&b'.');
            let y = *bytes.get(1).unwrap_or(&b'.');
            let staged = x != b'.';
            let unstaged = y != b'.';
            let status = if x == b'C' { "copy" } else { "rename" };
            index += 2;
            Some((normalize_rel(path), orig_path, status, staged, unstaged))
        } else if entry.starts_with("u ") {
            // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
            let mut fields = entry.splitn(11, ' ');
            let path = fields.nth(10).unwrap_or_default();
            index += 1;
            Some((normalize_rel(path), None, "modify", true, true))
        } else if let Some(path) = entry.strip_prefix("? ") {
            index += 1;
            Some((normalize_rel(path), None, "untracked", false, true))
        } else {
            index += 1;
            None
        };

        let Some((path, old_path, status, staged, unstaged)) = parsed else {
            continue;
        };
        if !plain_relative(&path) {
            continue;
        }
        if let Some(root) = local_root {
            let abs = root.join(&path);
            if let Some(roots) = protected.as_deref() {
                if safe_fs::is_protected(&abs, roots) {
                    continue;
                }
            }
            match std::fs::symlink_metadata(&abs) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                        continue;
                    }
                    if let Ok(resolved) = safe_fs::resolve_target(root, &abs, Expect::File) {
                        if !resolved.inside() {
                            continue;
                        }
                    } else {
                        continue;
                    }
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    // Deleted file: still ensure target resolves inside root.
                    if !safe_fs::resolve_target(root, &abs, Expect::FileOrNew)
                        .map(|r| r.inside())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                }
                Err(_) => continue,
            }
        }
        if files.len() >= MAX_WORKTREE_FILES {
            truncated = true;
            break;
        }
        let (additions, deletions) = numstat.get(&path).copied().unwrap_or((None, None));
        files.push(AcpWorktreeChange {
            path,
            old_path,
            status,
            staged,
            unstaged,
            additions,
            deletions,
        });
    }

    (branch, files, truncated)
}

/// Read up to `max_bytes + 1` bytes from a local regular file (refusing symlinks).
fn read_local_bounded(path: &Path, max_bytes: usize) -> Result<Option<(Vec<u8>, bool)>, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法读取文件信息：{err}")),
    };
    if meta.file_type().is_symlink() {
        return Err("目标文件为符号链接，已拒绝读取".into());
    }
    if !meta.file_type().is_file() {
        return Err("目标不是普通文件".into());
    }
    let mut file = std::fs::File::open(path).map_err(|err| format!("无法打开文件：{err}"))?;
    let mut bytes = Vec::new();
    file.by_ref()
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("无法读取文件内容：{err}"))?;
    let truncated = bytes.len() > max_bytes;
    if truncated {
        bytes.truncate(max_bytes);
    }
    Ok(Some((bytes, truncated)))
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes.contains(&0)
}

fn decode_utf8_prefix(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(error) => {
            // If truncated mid-UTF8 sequence, trim the incomplete trailing bytes.
            if error.error_len().is_none() {
                String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned()
            } else {
                String::from_utf8_lossy(bytes).into_owned()
            }
        }
    }
}

fn assemble_file_diff(
    path: String,
    old_path: Option<String>,
    status_hint: Option<&'static str>,
    old_raw: Option<(Vec<u8>, bool)>,
    new_raw: Option<(Vec<u8>, bool)>,
) -> AcpWorktreeFileDiff {
    let old_bin = old_raw.as_ref().is_some_and(|(bytes, _)| is_binary_bytes(bytes));
    let new_bin = new_raw.as_ref().is_some_and(|(bytes, _)| is_binary_bytes(bytes));
    let is_binary = old_bin || new_bin;
    let truncated = old_raw.as_ref().is_some_and(|(_, cut)| *cut) || new_raw.as_ref().is_some_and(|(_, cut)| *cut);
    if is_binary {
        return AcpWorktreeFileDiff {
            path,
            old_path,
            change: "binary",
            old_text: None,
            new_text: String::new(),
            is_binary: true,
            truncated,
        };
    }
    let change = match status_hint {
        Some("rename") => "rename",
        Some("copy") => "copy",
        _ if old_raw.is_none() => "add",
        _ if new_raw.is_none() => "delete",
        _ => "modify",
    };
    let old_text = old_raw.map(|(bytes, _)| decode_utf8_prefix(&bytes));
    let new_text = new_raw.map(|(bytes, _)| decode_utf8_prefix(&bytes)).unwrap_or_default();
    AcpWorktreeFileDiff {
        path,
        old_path,
        change,
        old_text,
        new_text,
        is_binary: false,
        truncated,
    }
}

/// Safe directory-scoped read-only Git worktree changes for pre-session launcher `@` mentions.
/// Validates the local directory via `safe_fs::resolve_local_target` (rejecting relative paths,
/// invalid syntax, missing paths, non-directories, and Cliora protected directories). Non-Git
/// directories return `Ok(AcpWorktreeChanges { available: false, reason: Some("not_git_repo"), .. })`.
pub fn directory_worktree_changes(directory: &Path) -> Result<AcpWorktreeChanges, String> {
    if directory.as_os_str().is_empty() {
        return Err("目录路径不能为空".into());
    }
    let root = safe_fs::resolve_local_target(directory, Expect::Directory)?;
    Ok(local_worktree_changes(&root))
}

/// Safe directory-scoped read-only Git worktree diff for one relative path in a local repository.
pub fn directory_worktree_file_diff(directory: &Path, requested_path: &str) -> Result<AcpWorktreeFileDiff, String> {
    if directory.as_os_str().is_empty() {
        return Err("目录路径不能为空".into());
    }
    let root = safe_fs::resolve_local_target(directory, Expect::Directory)?;
    local_worktree_file_diff(&root, requested_path)
}

/// Safe read-only file diff comparing the same repository-relative path between two local Git
/// candidate directories (Candidate A vs Candidate B in CompareSummaryDrawer, R3).
pub fn compare_directories_file_diff(
    left_directory: &Path,
    right_directory: &Path,
    requested_path: &str,
) -> Result<AcpWorktreeFileDiff, String> {
    if left_directory.as_os_str().is_empty() || right_directory.as_os_str().is_empty() {
        return Err("候选目录路径不能为空".into());
    }
    let rel = normalize_rel(requested_path.trim());
    if !plain_relative(&rel) {
        return Err("文件路径无效或越界".into());
    }
    let left_dir = safe_fs::resolve_local_target(left_directory, Expect::Directory)?;
    let right_dir = safe_fs::resolve_local_target(right_directory, Expect::Directory)?;
    let left_root = local_git_root(&left_dir).map_err(|reason| match reason {
        "git_missing" => "当前环境未找到 Git，无法对比候选文件差异".to_string(),
        _ => "左侧候选目录不是 Git 仓库，无法对比差异".to_string(),
    })?;
    let right_root = local_git_root(&right_dir).map_err(|reason| match reason {
        "git_missing" => "当前环境未找到 Git，无法对比候选文件差异".to_string(),
        _ => "右侧候选目录不是 Git 仓库，无法对比差异".to_string(),
    })?;

    let read_side = |root: &Path| -> Result<Option<(Vec<u8>, bool)>, String> {
        let abs = root.join(&rel);
        let expect = if std::fs::symlink_metadata(&abs).is_ok() {
            Expect::File
        } else {
            Expect::FileOrNew
        };
        match safe_fs::resolve_target(root, &abs, expect)? {
            Resolved::Inside(_) => {}
            Resolved::Outside(_) => return Err("目标文件超出候选仓库根目录，已拒绝读取".into()),
        }
        read_local_bounded(&abs, MAX_DIFF_FILE_BYTES)
    };

    let old_raw = read_side(&left_root)?;
    let new_raw = read_side(&right_root)?;
    if old_raw.is_none() && new_raw.is_none() {
        return Err("目标文件在两个候选工作区中均不存在".into());
    }
    Ok(assemble_file_diff(rel, None, None, old_raw, new_raw))
}

/// Read-only worktree changes for a local directory (shared by `Session` and tests).
pub(crate) fn local_worktree_changes(directory: &Path) -> AcpWorktreeChanges {
    let root = match local_git_root(directory) {
        Ok(root) => root,
        Err(reason) => return AcpWorktreeChanges::unavailable(reason),
    };
    let (ok, status_bytes, status_cut) = match run_git_bytes(
        &root,
        &["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--untracked-files=all"],
        MAX_GIT_STATUS_BYTES,
    ) {
        Ok(result) => result,
        Err(reason) => return AcpWorktreeChanges::unavailable(reason),
    };
    if !ok {
        return AcpWorktreeChanges::unavailable("read_failed");
    }
    let numstat = run_git_bytes(&root, &["diff", "--numstat", "-z", "HEAD"], MAX_GIT_STATUS_BYTES)
        .ok()
        .filter(|(ok, _, _)| *ok)
        .map(|(_, bytes, _)| parse_numstat_z(&bytes))
        .unwrap_or_default();
    let (branch, files, list_cut) = parse_porcelain_v2_z(&status_bytes, &numstat, Some(&root));
    AcpWorktreeChanges {
        available: true,
        reason: None,
        branch,
        files,
        truncated: status_cut || list_cut,
    }
}

/// Read-only diff of one changed file in a local Git worktree.
pub(crate) fn local_worktree_file_diff(directory: &Path, requested_path: &str) -> Result<AcpWorktreeFileDiff, String> {
    let rel = normalize_rel(requested_path.trim());
    if !plain_relative(&rel) {
        return Err("文件路径无效或越界".into());
    }
    let root = local_git_root(directory).map_err(|reason| match reason {
        "git_missing" => "当前环境未找到 Git，无法读取工作树差异".to_string(),
        _ => "当前会话目录不是 Git 仓库，无法读取工作树差异".to_string(),
    })?;
    let abs = root.join(&rel);
    let expect = if std::fs::symlink_metadata(&abs).is_ok() { Expect::File } else { Expect::FileOrNew };
    match safe_fs::resolve_target(&root, &abs, expect)? {
        Resolved::Inside(_) => {}
        Resolved::Outside(_) => return Err("目标文件超出仓库根目录，已拒绝读取".into()),
    }
    // Check if the path is a rename/copy so we fetch the right HEAD path.
    let status = local_worktree_changes(directory);
    let matched = status.files.iter().find(|entry| entry.path == rel);
    let old_path = matched.and_then(|entry| entry.old_path.clone());
    let status_hint = matched.map(|entry| entry.status);
    let head_lookup = old_path.as_deref().unwrap_or(&rel);

    let old_spec = format!("HEAD:{head_lookup}");
    let old_raw = match run_git_bytes(&root, &["show", &old_spec], MAX_DIFF_FILE_BYTES) {
        Ok((true, bytes, cut)) => Some((bytes, cut)),
        _ => None,
    };
    let new_raw = read_local_bounded(&abs, MAX_DIFF_FILE_BYTES)?;
    if old_raw.is_none() && new_raw.is_none() {
        return Err("目标文件不存在于 HEAD 或工作区".into());
    }
    Ok(assemble_file_diff(rel, old_path, status_hint, old_raw, new_raw))
}

impl Session {
    /// Read-only real Git worktree changes for this session. Never touches the
    /// local filesystem for an SSH or endpoint session.
    pub(super) fn worktree_changes(&self) -> AcpWorktreeChanges {
        match self.target() {
            TargetKind::Endpoint => AcpWorktreeChanges::unavailable("endpoint_unsupported"),
            TargetKind::Ssh => {
                let Some(channel) = self.channel() else {
                    return AcpWorktreeChanges::unavailable("ssh_unverified");
                };
                match channel.git_status() {
                    Ok(RemoteGitStatus::GitMissing) => AcpWorktreeChanges::unavailable("git_missing"),
                    Ok(RemoteGitStatus::NotGitRepo) => AcpWorktreeChanges::unavailable("not_git_repo"),
                    Ok(RemoteGitStatus::Ok { status_bytes, numstat_bytes }) => {
                        let numstat = parse_numstat_z(&numstat_bytes);
                        let (branch, files, truncated) = parse_porcelain_v2_z(&status_bytes, &numstat, None);
                        AcpWorktreeChanges {
                            available: true,
                            reason: None,
                            branch,
                            files,
                            truncated,
                        }
                    }
                    Err(_) => AcpWorktreeChanges::unavailable("read_failed"),
                }
            }
            TargetKind::Local => local_worktree_changes(&self.directory),
        }
    }

    /// Read-only diff for one changed path in this session's Git worktree.
    pub(super) fn worktree_file_diff(&self, path: &str) -> Result<AcpWorktreeFileDiff, String> {
        match self.target() {
            TargetKind::Endpoint => Err("HTTP/WebSocket 端点不支持读取工作树 Git 差异".into()),
            TargetKind::Ssh => {
                let Some(channel) = self.channel() else {
                    return Err("SSH 目标通道未验证，无法读取远端工作树差异".into());
                };
                let rel = normalize_rel(path.trim());
                if !plain_relative(&rel) {
                    return Err("文件路径无效或越界".into());
                }
                let changes = self.worktree_changes();
                if !changes.available {
                    return Err("远端会话目录不是可用的 Git 仓库".into());
                }
                let matched = changes.files.iter().find(|entry| entry.path == rel);
                let old_path = matched.and_then(|entry| entry.old_path.clone());
                let status_hint = matched.map(|entry| entry.status);
                let head_lookup = old_path.as_deref().unwrap_or(&rel);
                let remote_diff = channel.git_file_diff(&rel, head_lookup, MAX_DIFF_FILE_BYTES)?;
                let cap_pair = |opt: Option<Vec<u8>>| {
                    opt.map(|mut bytes| {
                        let cut = bytes.len() > MAX_DIFF_FILE_BYTES;
                        if cut {
                            bytes.truncate(MAX_DIFF_FILE_BYTES);
                        }
                        (bytes, cut)
                    })
                };
                let old_raw = cap_pair(remote_diff.old_bytes);
                let new_raw = cap_pair(remote_diff.new_bytes);
                if old_raw.is_none() && new_raw.is_none() {
                    return Err("目标文件不存在于 HEAD 或工作区".into());
                }
                Ok(assemble_file_diff(rel, old_path, status_hint, old_raw, new_raw))
            }
            TargetKind::Local => local_worktree_file_diff(&self.directory, path),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Cliora Test")
            .env("GIT_AUTHOR_EMAIL", "test@cliora.local")
            .env("GIT_COMMITTER_NAME", "Cliora Test")
            .env("GIT_COMMITTER_EMAIL", "test@cliora.local")
            .status()
            .expect("git should run");
        assert!(status.success(), "git {:?} failed", args);
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-b", "main"]);
        std::fs::write(dir.path().join("keep.txt"), "line1\nline2\n").unwrap();
        std::fs::write(dir.path().join("remove.txt"), "bye\n").unwrap();
        std::fs::write(dir.path().join("rename_me.txt"), "same content\n").unwrap();
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-m", "init"]);
        dir
    }

    #[test]
    fn non_git_directory_reports_not_git_repo() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello").unwrap();
        let changes = local_worktree_changes(dir.path());
        assert!(!changes.available);
        assert_eq!(changes.reason, Some("not_git_repo"));
        assert!(changes.files.is_empty());
        assert!(local_worktree_file_diff(dir.path(), "a.txt").is_err());
    }

    #[test]
    fn local_worktree_changes_and_diffs_cover_modify_delete_rename_untracked_binary_and_guards() {
        let repo = init_repo();
        std::fs::write(repo.path().join("keep.txt"), "line1\nline2-edited\nline3\n").unwrap();
        std::fs::remove_file(repo.path().join("remove.txt")).unwrap();
        git(repo.path(), &["mv", "rename_me.txt", "renamed.txt"]);
        std::fs::write(repo.path().join("fresh.txt"), "brand new\n").unwrap();
        std::fs::write(repo.path().join("bin.dat"), b"\x00\x01\x02\x03").unwrap();

        let changes = local_worktree_changes(repo.path());
        assert!(changes.available, "{changes:?}");
        assert_eq!(changes.branch.as_deref(), Some("main"));
        let by_path: HashMap<&str, &AcpWorktreeChange> =
            changes.files.iter().map(|entry| (entry.path.as_str(), entry)).collect();
        assert_eq!(by_path["keep.txt"].status, "modify");
        assert_eq!(by_path["remove.txt"].status, "delete");
        assert_eq!(by_path["renamed.txt"].status, "rename");
        assert_eq!(by_path["renamed.txt"].old_path.as_deref(), Some("rename_me.txt"));
        assert_eq!(by_path["fresh.txt"].status, "untracked");

        let mod_diff = local_worktree_file_diff(repo.path(), "keep.txt").unwrap();
        assert_eq!(mod_diff.change, "modify");
        assert_eq!(mod_diff.old_text.as_deref(), Some("line1\nline2\n"));
        assert_eq!(mod_diff.new_text, "line1\nline2-edited\nline3\n");

        let del_diff = local_worktree_file_diff(repo.path(), "remove.txt").unwrap();
        assert_eq!(del_diff.change, "delete");
        assert_eq!(del_diff.old_text.as_deref(), Some("bye\n"));
        assert_eq!(del_diff.new_text, "");

        let ren_diff = local_worktree_file_diff(repo.path(), "renamed.txt").unwrap();
        assert_eq!(ren_diff.change, "rename");
        assert_eq!(ren_diff.old_path.as_deref(), Some("rename_me.txt"));
        assert_eq!(ren_diff.old_text.as_deref(), Some("same content\n"));

        let add_diff = local_worktree_file_diff(repo.path(), "fresh.txt").unwrap();
        assert_eq!(add_diff.change, "add");
        assert!(add_diff.old_text.is_none());
        assert_eq!(add_diff.new_text, "brand new\n");

        let bin_diff = local_worktree_file_diff(repo.path(), "bin.dat").unwrap();
        assert!(bin_diff.is_binary);
        assert_eq!(bin_diff.change, "binary");
        assert!(bin_diff.old_text.is_none());
        assert_eq!(bin_diff.new_text, "");

        // Traversal and absolute paths are rejected.
        assert!(local_worktree_file_diff(repo.path(), "../outside.txt").is_err());
        assert!(local_worktree_file_diff(repo.path(), "/etc/passwd").is_err());

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            let secret = outside.path().join("secret.txt");
            std::fs::write(&secret, "secret").unwrap();
            let link = repo.path().join("escape.txt");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            let refreshed = local_worktree_changes(repo.path());
            assert!(!refreshed.files.iter().any(|entry| entry.path == "escape.txt"));
            assert!(local_worktree_file_diff(repo.path(), "escape.txt").is_err());
        }
    }

    #[test]
    fn oversize_file_is_bounded_and_marked_truncated() {
        let repo = init_repo();
        let big = "a".repeat(MAX_DIFF_FILE_BYTES + 4096);
        std::fs::write(repo.path().join("big.txt"), &big).unwrap();
        let diff = local_worktree_file_diff(repo.path(), "big.txt").unwrap();
        assert!(diff.truncated);
        assert_eq!(diff.new_text.len(), MAX_DIFF_FILE_BYTES);
    }

    #[test]
    fn local_git_root_strips_verbatim_prefix_and_passes_safe_fs_check_syntax() {
        let repo = init_repo();
        let root = local_git_root(repo.path()).unwrap();
        assert!(
            !root.to_string_lossy().starts_with(r"\\?\"),
            "git root must not carry verbatim prefix: {}",
            root.display()
        );
        safe_fs::check_syntax(&root).expect("local_git_root must pass safe_fs::check_syntax");
        safe_fs::check_syntax(&root.join("keep.txt"))
            .expect("root.join(rel) must pass safe_fs::check_syntax");
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\work\repo")),
            PathBuf::from(r"C:\work\repo")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\repo")),
            PathBuf::from(r"\\server\share\repo")
        );
    }

    #[test]
    fn directory_worktree_changes_validates_directory_and_lists_changes() {
        let repo = init_repo();
        std::fs::write(repo.path().join("keep.txt"), "edited\n").unwrap();
        let changes = directory_worktree_changes(repo.path()).unwrap();
        assert!(changes.available);
        assert!(changes.files.iter().any(|entry| entry.path == "keep.txt" && entry.status == "modify"));

        let plain = tempfile::tempdir().unwrap();
        let non_git = directory_worktree_changes(plain.path()).unwrap();
        assert!(!non_git.available);
        assert_eq!(non_git.reason, Some("not_git_repo"));

        assert!(directory_worktree_changes(&repo.path().join("does-not-exist")).is_err());
        assert!(directory_worktree_changes(&repo.path().join("keep.txt")).is_err());
    }

    #[test]
    fn directory_worktree_changes_rejects_protected_and_relative_paths() {
        assert!(directory_worktree_changes(Path::new("relative/repo")).is_err());
        assert!(directory_worktree_changes(Path::new(".")).is_err());

        let protected_repo = init_repo();
        safe_fs::protect(protected_repo.path());

        let err = directory_worktree_changes(protected_repo.path()).unwrap_err();
        assert!(err.contains("Cliora"), "expected protected directory refusal, got: {err}");

        #[cfg(unix)]
        {
            let holder = tempfile::tempdir().unwrap();
            let link = holder.path().join("link-to-protected-repo");
            std::os::unix::fs::symlink(protected_repo.path(), &link).unwrap();
            assert!(directory_worktree_changes(&link).is_err());
        }
    }

    #[test]
    fn directory_worktree_file_diff_and_compare_directories_file_diff_cover_candidate_diff_and_guards() {
        let left = init_repo();
        let right = init_repo();
        std::fs::write(left.path().join("keep.txt"), "candidate-a\n").unwrap();
        std::fs::write(right.path().join("keep.txt"), "candidate-b\n").unwrap();
        std::fs::write(right.path().join("only_b.txt"), "only in b\n").unwrap();
        std::fs::write(left.path().join("only_a.txt"), "only in a\n").unwrap();
        std::fs::write(right.path().join("bin.dat"), b"\x00\x01\x02").unwrap();

        let dir_diff = directory_worktree_file_diff(left.path(), "keep.txt").unwrap();
        assert_eq!(dir_diff.change, "modify");
        assert_eq!(dir_diff.old_text.as_deref(), Some("line1\nline2\n"));
        assert_eq!(dir_diff.new_text, "candidate-a\n");

        let cmp_mod = compare_directories_file_diff(left.path(), right.path(), "keep.txt").unwrap();
        assert_eq!(cmp_mod.change, "modify");
        assert_eq!(cmp_mod.old_text.as_deref(), Some("candidate-a\n"));
        assert_eq!(cmp_mod.new_text, "candidate-b\n");

        let cmp_add = compare_directories_file_diff(left.path(), right.path(), "only_b.txt").unwrap();
        assert_eq!(cmp_add.change, "add");
        assert!(cmp_add.old_text.is_none());
        assert_eq!(cmp_add.new_text, "only in b\n");

        let cmp_del = compare_directories_file_diff(left.path(), right.path(), "only_a.txt").unwrap();
        assert_eq!(cmp_del.change, "delete");
        assert_eq!(cmp_del.old_text.as_deref(), Some("only in a\n"));
        assert_eq!(cmp_del.new_text, "");

        let cmp_bin = compare_directories_file_diff(left.path(), right.path(), "bin.dat").unwrap();
        assert!(cmp_bin.is_binary);
        assert_eq!(cmp_bin.change, "binary");

        // Missing on both sides, path traversal, and non-Git directories are rejected.
        assert!(compare_directories_file_diff(left.path(), right.path(), "absent.txt").is_err());
        assert!(compare_directories_file_diff(left.path(), right.path(), "../escape.txt").is_err());
        let plain = tempfile::tempdir().unwrap();
        std::fs::write(plain.path().join("keep.txt"), "plain\n").unwrap();
        assert!(compare_directories_file_diff(plain.path(), right.path(), "keep.txt").is_err());
        assert!(directory_worktree_file_diff(plain.path(), "keep.txt").is_err());
        assert_eq!(GIT_DEADLINE, Duration::from_secs(5));
    }
}
