//! Native Git delivery loop shared by desktop (R1) and mobile companion (R2).
//!
//! Covers read-only branch/ahead-behind/staged/unstaged/commit inspection,
//! per-file & full stage/unstage, zero-API-key structural commit draft
//! generation, safe commit, Worktree merge (regular/squash) & rebase with
//! automatic conflict abort + explicit conflict-keep handoff, safe push
//! (strictly no force-push), and PR/MR creation via `gh`/`glab` or web URL
//! fallback.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::acp::checkpoint::{self, AcpHunkRange, ABSENT};
use crate::git_status::{find_git, git_directory};
use crate::safe_fs::{self, Expect, Resolved};

/// Maximum file size supported for single-hunk stage/unstage (512 KiB, matching hunk review).
const MAX_HUNK_FILE_BYTES: u64 = 512 * 1024;

/// Bound on captured stdout/stderr per git or PR CLI invocation (4 MiB).
const MAX_CMD_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Maximum recent commits returned in status snapshots.
const MAX_RECENT_COMMITS: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitInProgressOp {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitPrCliKind {
    Gh,
    Glab,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitMergeMode {
    Merge,
    Squash,
    Rebase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitMergeOutcome {
    Merged,
    Rebased,
    ConflictAborted,
    ConflictKept,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusFile {
    pub path: String,
    pub code: String,
    pub orig_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author: String,
    pub relative_time: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDraft {
    pub title: String,
    pub body: String,
    pub prompt_for_agent: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDeliveryStatus {
    pub available: bool,
    pub reason: Option<String>,
    pub repo_root: Option<String>,
    pub branch: Option<String>,
    pub detached_head: bool,
    pub head_oid: Option<String>,
    #[serde(default)]
    pub index_revision: Option<String>,
    #[serde(default)]
    pub worktree_revision: Option<String>,
    pub upstream: Option<String>,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub in_progress_op: Option<GitInProgressOp>,
    pub is_linked_worktree: bool,
    pub main_checkout: Option<String>,
    pub default_base_branch: Option<String>,
    pub staged_files: Vec<GitStatusFile>,
    pub unstaged_files: Vec<GitStatusFile>,
    pub untracked_files: Vec<GitStatusFile>,
    pub conflicted_files: Vec<String>,
    pub recent_commits: Vec<GitCommitSummary>,
    pub pr_cli: Option<GitPrCliKind>,
    pub web_pr_url: Option<String>,
}

impl GitDeliveryStatus {
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            available: false,
            reason: Some(reason.into()),
            ..Self::default()
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    pub title: String,
    pub body: Option<String>,
    #[serde(default)]
    pub stage_all: bool,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub oid: String,
    pub short_oid: String,
    pub title: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMergeWorktreeRequest {
    pub mode: GitMergeMode,
    pub target_branch: Option<String>,
    #[serde(default)]
    pub keep_conflicts: bool,
    pub squash_message: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMergeWorktreeResult {
    pub outcome: GitMergeOutcome,
    pub mode: GitMergeMode,
    pub source_branch: String,
    pub target_branch: String,
    pub conflicted_files: Vec<String>,
    pub conflict_directory: Option<String>,
    pub aborted: bool,
    pub agent_handoff_prompt: Option<String>,
    pub message: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushRequest {
    pub remote: Option<String>,
    #[serde(default)]
    pub set_upstream: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    pub remote: String,
    pub branch: String,
    pub upstream: Option<String>,
    pub remote_url: Option<String>,
    pub web_pr_url: Option<String>,
    pub output: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCreatePrRequest {
    pub title: String,
    pub body: Option<String>,
    pub base_branch: Option<String>,
    #[serde(default)]
    pub draft: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCreatePrResult {
    pub created: bool,
    pub cli_used: Option<GitPrCliKind>,
    pub pr_url: Option<String>,
    pub fallback_web_url: Option<String>,
    pub branch: String,
    pub message: String,
}

/// Outcome of staging or unstaging one reviewed worktree hunk (R3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHunkActionResult {
    /// "applied", "conflict" or "unavailable".
    pub status: &'static str,
    /// For conflict: base_changed, file_changed or hunk_mismatch;
    /// for unavailable: not_git_repo, bare_repo, git_missing, outside, symlink,
    /// unsupported_path, too_large, binary, not_utf8, not_found or read_failed.
    pub reason: Option<&'static str>,
    pub path: String,
    pub delivery_status: Option<GitDeliveryStatus>,
}

struct CmdOutput {
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

impl CmdOutput {
    fn stdout_text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }

    fn combined_error(&self, fallback: &str) -> String {
        let stderr = self.stderr_text().trim().to_owned();
        if !stderr.is_empty() {
            return stderr;
        }
        let stdout = self.stdout_text().trim().to_owned();
        if !stdout.is_empty() {
            return stdout;
        }
        fallback.to_owned()
    }
}

fn read_bounded(mut stream: impl Read) -> Vec<u8> {
    let mut buf = Vec::new();
    let _ = (&mut stream).take(MAX_CMD_OUTPUT_BYTES as u64).read_to_end(&mut buf);
    buf
}

fn run_program(program: &Path, cwd: &Path, args: &[&str], read_only: bool) -> Result<CmdOutput, String> {
    let mut cmd = crate::background_process::command(program);
    cmd.current_dir(git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if read_only {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("无法启动命令 {}: {error}", program.display()))?;
    let stdout_handle = child.stdout.take().map(|s| std::thread::spawn(move || read_bounded(s)));
    let stderr_handle = child.stderr.take().map(|s| std::thread::spawn(move || read_bounded(s)));
    let status = child
        .wait()
        .map_err(|error| format!("等待命令退出失败：{error}"))?;
    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok(CmdOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

fn run_git_cmd(cwd: &Path, args: &[&str], read_only: bool) -> Result<CmdOutput, String> {
    let git = find_git().ok_or_else(|| "未检测到可用的 Git 命令".to_string())?;
    run_program(&git, cwd, args, read_only)
}

fn run_git_cmd_with_stdin(
    cwd: &Path,
    args: &[&str],
    read_only: bool,
    stdin_bytes: &[u8],
) -> Result<CmdOutput, String> {
    let git = find_git().ok_or_else(|| "未检测到可用的 Git 命令".to_string())?;
    let mut cmd = crate::background_process::command(git);
    cmd.current_dir(git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if read_only {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("无法启动 Git：{error}"))?;
    let payload = stdin_bytes.to_vec();
    let writer = child
        .stdin
        .take()
        .map(|mut stdin| std::thread::spawn(move || stdin.write_all(&payload)));
    let stdout_handle = child.stdout.take().map(|s| std::thread::spawn(move || read_bounded(s)));
    let stderr_handle = child.stderr.take().map(|s| std::thread::spawn(move || read_bounded(s)));
    let status = child
        .wait()
        .map_err(|error| format!("等待 Git 退出失败：{error}"))?;
    if let Some(handle) = writer {
        let _ = handle.join();
    }
    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok(CmdOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

fn find_binary(names: &[&str]) -> Option<PathBuf> {
    crate::process_environment::directories()
        .into_iter()
        .find_map(|dir| names.iter().map(|name| dir.join(name)).find(|path| path.is_file()))
}

fn find_pr_cli(remote_url: Option<&str>) -> Option<(GitPrCliKind, PathBuf)> {
    let gh_names: &[&str] = if cfg!(windows) { &["gh.exe", "gh.cmd", "gh"] } else { &["gh"] };
    let glab_names: &[&str] = if cfg!(windows) { &["glab.exe", "glab.cmd", "glab"] } else { &["glab"] };
    let is_gitlab = remote_url
        .map(|u| u.to_ascii_lowercase().contains("gitlab"))
        .unwrap_or(false);
    if is_gitlab {
        if let Some(path) = find_binary(glab_names) {
            return Some((GitPrCliKind::Glab, path));
        }
        if let Some(path) = find_binary(gh_names) {
            return Some((GitPrCliKind::Gh, path));
        }
    } else {
        if let Some(path) = find_binary(gh_names) {
            return Some((GitPrCliKind::Gh, path));
        }
        if let Some(path) = find_binary(glab_names) {
            return Some((GitPrCliKind::Glab, path));
        }
    }
    None
}

fn unavailable_status(reason: &str) -> GitDeliveryStatus {
    GitDeliveryStatus {
        available: false,
        reason: Some(reason.to_owned()),
        ..Default::default()
    }
}

fn sanitize_remote_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(scheme_end) = trimmed.find("://") {
        let rest = &trimmed[scheme_end + 3..];
        if let Some(at_pos) = rest.find('@') {
            let slash_pos = rest.find('/').unwrap_or(rest.len());
            if at_pos < slash_pos {
                return format!("{}://{}", &trimmed[..scheme_end], &rest[at_pos + 1..]);
            }
        }
    }
    trimmed.to_owned()
}

fn normalize_https_repo_base(remote_url: &str) -> Option<(String, String)> {
    let sanitized = sanitize_remote_url(remote_url);
    let cleaned = sanitized.trim_end_matches('/').trim_end_matches(".git");
    if let Some(rest) = cleaned.strip_prefix("https://").or_else(|| cleaned.strip_prefix("http://")) {
        let (host, path) = rest.split_once('/')?;
        if host.is_empty() || path.is_empty() {
            return None;
        }
        return Some((host.to_ascii_lowercase(), format!("https://{host}/{path}")));
    }
    if let Some(rest) = cleaned.strip_prefix("ssh://") {
        let after_user = rest.split_once('@').map(|(_, r)| r).unwrap_or(rest);
        let (host_port, path) = after_user.split_once('/')?;
        let host = host_port.split(':').next().unwrap_or(host_port);
        if host.is_empty() || path.is_empty() {
            return None;
        }
        return Some((host.to_ascii_lowercase(), format!("https://{host}/{path}")));
    }
    // SCP-like syntax: git@github.com:owner/repo
    if let Some((user_host, path)) = cleaned.split_once(':') {
        if !user_host.contains('/') {
            let host = user_host.split_once('@').map(|(_, h)| h).unwrap_or(user_host);
            let path = path.trim_start_matches('/');
            if !host.is_empty() && !path.is_empty() {
                return Some((host.to_ascii_lowercase(), format!("https://{host}/{path}")));
            }
        }
    }
    None
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

/// Build a remote web PR/MR creation URL from remote URL + branch + optional base branch.
pub fn build_web_pr_url(remote_url: &str, branch: &str, base_branch: Option<&str>) -> Option<String> {
    let (host, base_repo_url) = normalize_https_repo_base(remote_url)?;
    let encoded_branch = percent_encode_segment(branch);
    let encoded_base = base_branch.filter(|b| !b.is_empty() && *b != branch).map(percent_encode_segment);

    if host.contains("gitlab") {
        let mut url = format!("{base_repo_url}/-/merge_requests/new?merge_request%5Bsource_branch%5D={encoded_branch}");
        if let Some(base) = encoded_base {
            url.push_str(&format!("&merge_request%5Btarget_branch%5D={base}"));
        }
        return Some(url);
    }
    if host.contains("bitbucket") {
        let mut url = format!("{base_repo_url}/pull-requests/new?source={encoded_branch}");
        if let Some(base) = encoded_base {
            url.push_str(&format!("&dest={base}"));
        }
        return Some(url);
    }
    // GitHub / Gitea / Forgejo / default compare URL
    if let Some(base) = encoded_base {
        Some(format!("{base_repo_url}/compare/{base}...{encoded_branch}?expand=1"))
    } else {
        Some(format!("{base_repo_url}/compare/{encoded_branch}?expand=1"))
    }
}

fn detect_in_progress_op(git_dir: &Path) -> Option<GitInProgressOp> {
    if git_dir.join("MERGE_HEAD").exists() {
        Some(GitInProgressOp::Merge)
    } else if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        Some(GitInProgressOp::Rebase)
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        Some(GitInProgressOp::CherryPick)
    } else if git_dir.join("REVERT_HEAD").exists() {
        Some(GitInProgressOp::Revert)
    } else if git_dir.join("BISECT_LOG").exists() {
        Some(GitInProgressOp::Bisect)
    } else {
        None
    }
}

fn resolve_git_path(cwd: &Path, raw: &str) -> PathBuf {
    let p = PathBuf::from(raw.trim());
    let joined = if p.is_absolute() { p } else { cwd.join(p) };
    std::fs::canonicalize(&joined).unwrap_or(joined)
}

fn detect_default_base_branch(
    cwd: &Path,
    remote_name: Option<&str>,
    main_checkout: Option<&Path>,
    current_branch: Option<&str>,
) -> Option<String> {
    if let Some(remote) = remote_name {
        let symref = format!("refs/remotes/{remote}/HEAD");
        if let Ok(out) = run_git_cmd(cwd, &["symbolic-ref", "--short", &symref], true) {
            if out.success {
                let text = out.stdout_text().trim().to_owned();
                if let Some(stripped) = text.strip_prefix(&format!("{remote}/")) {
                    if !stripped.is_empty() {
                        return Some(stripped.to_owned());
                    }
                }
            }
        }
    }
    if let Some(main_dir) = main_checkout {
        if let Ok(out) = run_git_cmd(main_dir, &["symbolic-ref", "--short", "HEAD"], true) {
            if out.success {
                let branch = out.stdout_text().trim().to_owned();
                if !branch.is_empty() {
                    return Some(branch);
                }
            }
        }
    }
    for candidate in ["main", "master"] {
        let ref_name = format!("refs/heads/{candidate}");
        if let Ok(out) = run_git_cmd(cwd, &["show-ref", "--verify", "--quiet", &ref_name], true) {
            if out.success {
                return Some(candidate.to_owned());
            }
        }
    }
    current_branch.map(str::to_owned)
}

fn read_recent_commits(cwd: &Path) -> Vec<GitCommitSummary> {
    let limit_arg = format!("-n{MAX_RECENT_COMMITS}");
    let Ok(out) = run_git_cmd(
        cwd,
        &["log", &limit_arg, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cr"],
        true,
    ) else {
        return Vec::new();
    };
    if !out.success {
        return Vec::new();
    }
    out.stdout_text()
        .lines()
        .filter_map(|line| {
            let mut parts = line.split('\x1f');
            let oid = parts.next()?.trim().to_owned();
            let short_oid = parts.next()?.trim().to_owned();
            let subject = parts.next()?.trim().to_owned();
            let author = parts.next()?.trim().to_owned();
            let relative_time = parts.next()?.trim().to_owned();
            if oid.is_empty() {
                return None;
            }
            Some(GitCommitSummary {
                oid,
                short_oid,
                subject,
                author,
                relative_time,
            })
        })
        .collect()
}

fn parse_porcelain_v2_z(bytes: &[u8], status: &mut GitDeliveryStatus) {
    let mut iter = bytes.split(|b| *b == 0);
    while let Some(raw) = iter.next() {
        if raw.is_empty() {
            continue;
        }
        let record = String::from_utf8_lossy(raw);
        if let Some(rest) = record.strip_prefix("# ") {
            if let Some(oid) = rest.strip_prefix("branch.oid ") {
                let oid = oid.trim();
                if oid != "(initial)" && !oid.is_empty() {
                    status.head_oid = Some(oid.to_owned());
                }
            } else if let Some(head) = rest.strip_prefix("branch.head ") {
                let head = head.trim();
                if head == "(detached)" {
                    status.detached_head = true;
                    status.branch = None;
                } else if !head.is_empty() {
                    status.detached_head = false;
                    status.branch = Some(head.to_owned());
                }
            } else if let Some(upstream) = rest.strip_prefix("branch.upstream ") {
                let upstream = upstream.trim();
                if !upstream.is_empty() {
                    status.upstream = Some(upstream.to_owned());
                }
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                for token in ab.split_whitespace() {
                    if let Some(a) = token.strip_prefix('+') {
                        status.ahead = a.parse::<u32>().unwrap_or(0);
                    } else if let Some(b) = token.strip_prefix('-') {
                        status.behind = b.parse::<u32>().unwrap_or(0);
                    }
                }
            }
            continue;
        }

        if let Some(rest) = record.strip_prefix("? ") {
            if !rest.is_empty() {
                status.untracked_files.push(GitStatusFile {
                    path: rest.to_owned(),
                    code: "?".into(),
                    orig_path: None,
                });
            }
            continue;
        }

        if let Some(rest) = record.strip_prefix("1 ") {
            // Format: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let parts: Vec<&str> = rest.splitn(8, ' ').collect();
            if parts.len() == 8 {
                let xy = parts[0];
                let path = parts[7];
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.');
                let y = chars.next().unwrap_or('.');
                if x != '.' {
                    status.staged_files.push(GitStatusFile {
                        path: path.to_owned(),
                        code: x.to_string(),
                        orig_path: None,
                    });
                }
                if y != '.' {
                    status.unstaged_files.push(GitStatusFile {
                        path: path.to_owned(),
                        code: y.to_string(),
                        orig_path: None,
                    });
                }
            }
            continue;
        }

        if let Some(rest) = record.strip_prefix("2 ") {
            // Format: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
            let parts: Vec<&str> = rest.splitn(9, ' ').collect();
            let orig_path = iter
                .next()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .filter(|s| !s.is_empty());
            if parts.len() == 9 {
                let xy = parts[0];
                let path = parts[8];
                let mut chars = xy.chars();
                let x = chars.next().unwrap_or('.');
                let y = chars.next().unwrap_or('.');
                if x != '.' {
                    status.staged_files.push(GitStatusFile {
                        path: path.to_owned(),
                        code: x.to_string(),
                        orig_path: orig_path.clone(),
                    });
                }
                if y != '.' {
                    status.unstaged_files.push(GitStatusFile {
                        path: path.to_owned(),
                        code: y.to_string(),
                        orig_path,
                    });
                }
            }
            continue;
        }

        if let Some(rest) = record.strip_prefix("u ") {
            // Format: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                status.conflicted_files.push(parts[9].to_owned());
            }
        }
    }
}

// Porcelain v2 binds HEAD, paths, modes and the full staged object IDs.
// For "add all" also bind the bytes that Git would take from the worktree.
// Never follow a link, read a protected file or silently hash a partial list.
// A large or unsupported worktree can still be staged file by file.
fn worktree_revision(status: &GitDeliveryStatus) -> Option<String> {
    if !status.conflicted_files.is_empty() {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(status.index_revision.as_ref()?.as_bytes());
    let root = Path::new(status.repo_root.as_ref()?);
    let mut remaining = 32 * 1024 * 1024;
    for (i, item) in status.unstaged_files.iter().chain(&status.untracked_files).enumerate() {
        if i >= 1024 {
            return None;
        }
        if item.code == "D" {
            continue;
        }
        let file = root.join(&item.path);
        let resolved = crate::safe_fs::resolve_target(root, &file, crate::safe_fs::Expect::File).ok()?;
        if !resolved.inside() {
            return None;
        }
        let data = crate::safe_fs::read_regular_bytes(&file, remaining).ok()??;
        remaining -= data.len() as u64;
        hash.update((data.len() as u64).to_le_bytes());
        hash.update(data);
    }
    Some(crate::hex_lower(&hash.finalize()))
}

fn check_revision(status: &GitDeliveryStatus, all: bool, expected: Option<&str>) -> Result<(), String> {
    let actual = if all { &status.worktree_revision } else { &status.index_revision };
    if expected.is_none() || actual.as_deref() != expected {
        return Err("无法核对 Git 内容或内容已变化，请刷新并重新确认；大文件请逐个暂存。".into());
    }
    Ok(())
}

/// Inspect complete Git delivery status for a local workspace/worktree directory.
pub fn inspect_status(cwd: &Path) -> GitDeliveryStatus {
    inspect_status_inner(cwd, true, true)
}

// Don't query remotes, PR tools or history between checking the content and
// writing it. Index-only operations don't need to read unstaged file bodies.
fn inspect_status_inner(cwd: &Path, full: bool, hash_worktree: bool) -> GitDeliveryStatus {
    if !cwd.is_dir() {
        return unavailable_status("not_found");
    }
    if find_git().is_none() {
        return unavailable_status("git_missing");
    }

    let Ok(bare_out) = run_git_cmd(cwd, &["rev-parse", "--is-bare-repository"], true) else {
        return unavailable_status("git_failed");
    };
    if !bare_out.success {
        return unavailable_status("not_git_repo");
    }
    if bare_out.stdout_text().trim() == "true" {
        return unavailable_status("bare_repo");
    }

    let Ok(top_out) = run_git_cmd(cwd, &["rev-parse", "--show-toplevel"], true) else {
        return unavailable_status("not_git_repo");
    };
    if !top_out.success {
        return unavailable_status("not_git_repo");
    }
    let Ok(top) = std::str::from_utf8(&top_out.stdout) else {
        return unavailable_status("invalid_repo_root");
    };
    let repo_root = top.strip_suffix("\r\n").or_else(|| top.strip_suffix('\n')).unwrap_or(top).to_owned();
    if repo_root.is_empty() {
        return unavailable_status("not_git_repo");
    }

    let git_dir = run_git_cmd(cwd, &["rev-parse", "--git-dir"], true)
        .ok()
        .filter(|o| o.success)
        .map(|o| resolve_git_path(cwd, &o.stdout_text()));
    let git_common_dir = run_git_cmd(cwd, &["rev-parse", "--git-common-dir"], true)
        .ok()
        .filter(|o| o.success)
        .map(|o| resolve_git_path(cwd, &o.stdout_text()));

    let is_linked_worktree = match (&git_dir, &git_common_dir) {
        (Some(gd), Some(gcd)) => gd != gcd,
        _ => false,
    };
    let main_checkout_path = if is_linked_worktree {
        git_common_dir.as_ref().and_then(|gcd| {
            if gcd.file_name().and_then(|n| n.to_str()) == Some(".git") {
                gcd.parent().filter(|p| p.is_dir()).map(Path::to_path_buf)
            } else {
                None
            }
        })
    } else {
        None
    };

    let mut status = GitDeliveryStatus {
        available: true,
        reason: None,
        repo_root: Some(repo_root),
        in_progress_op: git_dir.as_deref().and_then(detect_in_progress_op),
        is_linked_worktree,
        main_checkout: main_checkout_path.as_ref().map(|p| crate::safe_fs::display(p)),
        ..Default::default()
    };

    if let Ok(porcelain) = run_git_cmd(
        cwd,
        &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
        true,
    ) {
        if porcelain.success {
            if porcelain.stdout.len() >= MAX_CMD_OUTPUT_BYTES {
                return unavailable_status("status_truncated");
            }
            parse_porcelain_v2_z(&porcelain.stdout, &mut status);
            let mut hash = Sha256::new();
            hash.update(status.repo_root.as_deref().unwrap_or_default().as_bytes());
            hash.update([0]);
            hash.update(&porcelain.stdout);
            status.index_revision = Some(crate::hex_lower(&hash.finalize()));
            if hash_worktree && std::str::from_utf8(&porcelain.stdout).is_ok() {
                status.worktree_revision = worktree_revision(&status);
            }
        }
    }

    if !full {
        return status;
    }

    // Resolve remote name & sanitized URL.
    let remote_name = status
        .upstream
        .as_deref()
        .and_then(|up| up.split_once('/').map(|(r, _)| r.to_owned()))
        .or_else(|| {
            run_git_cmd(cwd, &["remote"], true)
                .ok()
                .filter(|o| o.success)
                .and_then(|o| {
                    let remotes: Vec<String> = o
                        .stdout_text()
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .map(str::to_owned)
                        .collect();
                    if remotes.iter().any(|r| r == "origin") {
                        Some("origin".to_owned())
                    } else {
                        remotes.into_iter().next()
                    }
                })
        });

    let remote_url = remote_name.as_deref().and_then(|remote| {
        run_git_cmd(cwd, &["remote", "get-url", remote], true)
            .ok()
            .filter(|o| o.success)
            .map(|o| sanitize_remote_url(&o.stdout_text()))
            .filter(|s| !s.is_empty())
    });

    status.default_base_branch = detect_default_base_branch(
        cwd,
        remote_name.as_deref(),
        main_checkout_path.as_deref(),
        status.branch.as_deref(),
    );
    status.remote_name = remote_name;
    status.remote_url = remote_url;
    status.recent_commits = read_recent_commits(cwd);
    status.pr_cli = find_pr_cli(status.remote_url.as_deref()).map(|(kind, _)| kind);
    status.web_pr_url = match (&status.remote_url, &status.branch) {
        (Some(url), Some(branch)) => build_web_pr_url(url, branch, status.default_base_branch.as_deref()),
        _ => None,
    };

    status
}

fn validate_git_relative_paths(paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("文件路径列表不能为空".into());
    }
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        if raw.is_empty() || raw.contains('\0') {
            return Err("包含无效文件路径".into());
        }
        // Porcelain -z returns the literal name. Spaces are significant,
        // and on Unix a backslash can be part of a file name.
        #[cfg(windows)]
        let normalized = raw.replace('\\', "/");
        #[cfg(not(windows))]
        let normalized = raw.clone();
        let p = Path::new(&normalized);
        if p.is_absolute() {
            return Err("只允许仓库内的相对路径".into());
        }
        for comp in p.components() {
            if !matches!(comp, Component::Normal(_)) {
                return Err("路径不允许包含上级目录穿越".into());
            }
        }
        out.push(normalized);
    }
    Ok(out)
}

fn ensure_available(status: &GitDeliveryStatus) -> Result<(), String> {
    if !status.available {
        let msg = match status.reason.as_deref() {
            Some("not_git_repo") => "当前目录不是 Git 仓库",
            Some("bare_repo") => "裸仓库不支持工作区 Git 操作",
            Some("git_missing") => "未检测到可用的 Git 命令",
            _ => "无法读取当前 Git 仓库状态",
        };
        return Err(msg.into());
    }
    Ok(())
}

/// Stage specific files (relative paths) or all changes when `paths` is `None`.
pub fn stage_files(cwd: &Path, paths: Option<&[String]>, expected_revision: Option<&str>) -> Result<GitDeliveryStatus, String> {
    let status = inspect_status_inner(cwd, false, paths.is_none());
    ensure_available(&status)?;
    // Porcelain paths are relative to the worktree root even when the
    // session was launched in a nested project.
    let root = delivery_root(&status)?;

    if paths.is_none() {
        // An unmerged index can outlive MERGE_HEAD (e.g. stash apply).
        // add -A would silently mark these unreviewed paths resolved.
        if !status.conflicted_files.is_empty() {
            return Err("请先处理冲突文件，再暂存全部改动。".into());
        }
        check_revision(&status, true, expected_revision)?;
    }
    let out = match paths {
        None => run_git_cmd(root, &["add", "-A"], false)?,
        Some(list) => {
            let valid = validate_git_relative_paths(list)?;
            if !valid.iter().all(|path| status.unstaged_files.iter()
                .chain(&status.untracked_files).any(|file| &file.path == path)) {
                return Err("待暂存的文件已变化，请刷新后重试。".into());
            }
            let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
            args.extend(valid.iter().map(String::as_str));
            run_git_cmd(root, &args, false)?
        }
    };
    if !out.success {
        return Err(out.combined_error("暂存文件失败"));
    }
    Ok(inspect_status(cwd))
}

fn delivery_root(status: &GitDeliveryStatus) -> Result<&Path, String> {
    status.repo_root.as_deref().map(Path::new)
        .filter(|path| path.is_absolute() && status.index_revision.is_some())
        .ok_or_else(|| "无法核对 Git 仓库根目录或索引，请刷新后重试。".to_owned())
}

/// Unstage specific files (relative paths) or all staged changes.
pub fn unstage_files(cwd: &Path, paths: Option<&[String]>) -> Result<GitDeliveryStatus, String> {
    let status = inspect_status_inner(cwd, false, false);
    ensure_available(&status)?;
    let root = delivery_root(&status)?;
    let has_head = status.head_oid.is_some();

    let out = match paths {
        None => {
            if has_head {
                run_git_cmd(root, &["reset", "HEAD", "--"], false)?
            } else {
                run_git_cmd(root, &["rm", "--cached", "-r", "--ignore-unmatch", "."], false)?
            }
        }
        Some(list) => {
            let valid = validate_git_relative_paths(list)?;
            if !valid.iter().all(|path| status.staged_files.iter().any(|file| &file.path == path)) {
                return Err("已暂存的文件已变化，请刷新后重试。".into());
            }
            let mut args = if has_head {
                vec!["--literal-pathspecs", "reset", "HEAD", "--"]
            } else {
                vec!["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "--"]
            };
            args.extend(valid.iter().map(String::as_str));
            run_git_cmd(root, &args, false)?
        }
    };
    if !out.success {
        return Err(out.combined_error("取消暂存失败"));
    }
    Ok(inspect_status(cwd))
}

fn hunk_outcome(
    status: &'static str,
    reason: Option<&'static str>,
    path: String,
    delivery_status: Option<GitDeliveryStatus>,
) -> GitHunkActionResult {
    GitHunkActionResult {
        status,
        reason,
        path,
        delivery_status,
    }
}

fn hash_bytes_or_absent(bytes: Option<&[u8]>) -> String {
    bytes
        .map(|data| crate::hex_lower(&Sha256::digest(data)))
        .unwrap_or_else(|| ABSENT.to_owned())
}

fn read_index_blob(root: &Path, repo_rel: &str) -> Result<Option<(String, Vec<u8>)>, &'static str> {
    let ls = run_git_cmd(root, &["--literal-pathspecs", "ls-files", "-s", "-z", "--", repo_rel], true)
        .map_err(|_| "read_failed")?;
    if !ls.success {
        return Err("read_failed");
    }
    for entry in ls.stdout.split(|b| *b == 0) {
        if entry.is_empty() {
            continue;
        }
        let Ok(text) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((meta, path)) = text.split_once('\t') else {
            continue;
        };
        if path.replace('\\', "/") != repo_rel {
            continue;
        }
        let mut parts = meta.split(' ');
        let mode = parts.next().unwrap_or_default();
        let oid = parts.next().unwrap_or_default();
        let stage = parts.next().unwrap_or_default();
        if stage != "0" || (mode != "100644" && mode != "100755") || !crate::git_status::is_oid(oid) {
            continue;
        }
        let cat = run_git_cmd(root, &["cat-file", "blob", oid], true).map_err(|_| "read_failed")?;
        if !cat.success {
            return Err("read_failed");
        }
        if cat.stdout.len() as u64 > MAX_HUNK_FILE_BYTES {
            return Err("too_large");
        }
        return Ok(Some((mode.to_owned(), cat.stdout)));
    }
    Ok(None)
}

struct HeadBlobEntry {
    mode: String,
    oid: String,
    bytes: Vec<u8>,
}

fn read_head_blob_and_mode(root: &Path, repo_rel: &str) -> Result<Option<HeadBlobEntry>, &'static str> {
    let ls = run_git_cmd(root, &["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", repo_rel], true)
        .map_err(|_| "read_failed")?;
    if !ls.success {
        return Ok(None);
    }
    for entry in ls.stdout.split(|b| *b == 0) {
        if entry.is_empty() {
            continue;
        }
        let Ok(text) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((meta, path)) = text.split_once('\t') else {
            continue;
        };
        if path.replace('\\', "/") != repo_rel {
            continue;
        }
        let mut parts = meta.split(' ');
        let mode = parts.next().unwrap_or_default();
        let kind = parts.next().unwrap_or_default();
        let oid = parts.next().unwrap_or_default();
        if kind != "blob" || (mode != "100644" && mode != "100755") || !crate::git_status::is_oid(oid) {
            continue;
        }
        let cat = run_git_cmd(root, &["cat-file", "blob", oid], true).map_err(|_| "read_failed")?;
        if !cat.success {
            return Err("read_failed");
        }
        if cat.stdout.len() as u64 > MAX_HUNK_FILE_BYTES {
            return Err("too_large");
        }
        return Ok(Some(HeadBlobEntry {
            mode: mode.to_owned(),
            oid: oid.to_owned(),
            bytes: cat.stdout,
        }));
    }
    Ok(None)
}

fn write_blob_to_index(root: &Path, repo_rel: &str, mode: &str, content: &[u8]) -> Result<(), String> {
    let hashed = run_git_cmd_with_stdin(root, &["hash-object", "-w", "--stdin"], false, content)?;
    if !hashed.success {
        return Err(hashed.combined_error("写入 Git 对象失败"));
    }
    let oid = hashed.stdout_text().trim().to_owned();
    if !crate::git_status::is_oid(&oid) {
        return Err("生成的 Git 对象编号无效".into());
    }
    let cacheinfo = format!("{mode},{oid},{repo_rel}");
    let updated = run_git_cmd(root, &["update-index", "--add", "--cacheinfo", &cacheinfo], false)?;
    if !updated.success {
        return Err(updated.combined_error("更新 Git 暂存区失败"));
    }
    Ok(())
}

fn remove_from_index(root: &Path, repo_rel: &str) -> Result<(), String> {
    let removed = run_git_cmd(root, &["--literal-pathspecs", "update-index", "--force-remove", "--", repo_rel], false)?;
    if !removed.success {
        return Err(removed.combined_error("从 Git 暂存区移除路径失败"));
    }
    Ok(())
}

/// Build a single-hunk unified diff patch from `(base -> current)` with up to 3 lines of context
/// for incremental `git apply --cached` / `git apply --cached --reverse`.
fn build_single_hunk_patch(
    repo_rel: &str,
    base: &[u8],
    current: &[u8],
    hunk: AcpHunkRange,
) -> Option<(Vec<u8>, bool)> {
    if hunk.old_start == 0 || hunk.new_start == 0 || (hunk.old_count == 0 && hunk.new_count == 0) {
        return None;
    }
    let base_lines: Vec<&[u8]> = base.split_inclusive(|b| *b == b'\n').collect();
    let current_lines: Vec<&[u8]> = current.split_inclusive(|b| *b == b'\n').collect();
    let old_from = hunk.old_start - 1;
    let old_to = old_from.checked_add(hunk.old_count)?;
    let new_from = hunk.new_start - 1;
    let new_to = new_from.checked_add(hunk.new_count)?;
    if old_to > base_lines.len() || new_to > current_lines.len() {
        return None;
    }

    let mut ctx_before = 0usize;
    while ctx_before < 3 && ctx_before < old_from && ctx_before < new_from {
        if base_lines[old_from - 1 - ctx_before] == current_lines[new_from - 1 - ctx_before] {
            ctx_before += 1;
        } else {
            break;
        }
    }
    let mut ctx_after = 0usize;
    while ctx_after < 3 && old_to + ctx_after < base_lines.len() && new_to + ctx_after < current_lines.len() {
        if base_lines[old_to + ctx_after] == current_lines[new_to + ctx_after] {
            ctx_after += 1;
        } else {
            break;
        }
    }

    let patch_old_count = ctx_before + hunk.old_count + ctx_after;
    let patch_new_count = ctx_before + hunk.new_count + ctx_after;
    let patch_old_start = if patch_old_count == 0 {
        old_from
    } else {
        old_from - ctx_before + 1
    };
    let patch_new_start = if patch_new_count == 0 {
        new_from
    } else {
        new_from - ctx_before + 1
    };

    let mut patch = Vec::new();
    patch.extend_from_slice(format!("--- a/{repo_rel}\n+++ b/{repo_rel}\n").as_bytes());
    patch.extend_from_slice(
        format!("@@ -{patch_old_start},{patch_old_count} +{patch_new_start},{patch_new_count} @@\n").as_bytes(),
    );
    let push_line = |out: &mut Vec<u8>, prefix: u8, line: &[u8]| {
        out.push(prefix);
        out.extend_from_slice(line);
        if !line.ends_with(b"\n") {
            out.extend_from_slice(b"\n\\ No newline at end of file\n");
        }
    };
    for line in &base_lines[old_from - ctx_before..old_from] {
        push_line(&mut patch, b' ', line);
    }
    for line in &base_lines[old_from..old_to] {
        push_line(&mut patch, b'-', line);
    }
    for line in &current_lines[new_from..new_to] {
        push_line(&mut patch, b'+', line);
    }
    for line in &base_lines[old_to..old_to + ctx_after] {
        push_line(&mut patch, b' ', line);
    }
    Some((patch, ctx_before == 0 && ctx_after == 0))
}

fn align_lf_if_needed(bytes: Vec<u8>, reference: Option<&[u8]>) -> Vec<u8> {
    let Some(reference) = reference else {
        return bytes;
    };
    if reference.contains(&b'\r') || !bytes.contains(&b'\r') {
        return bytes;
    }
    // Strip CR before LF when index/HEAD stores LF and disk has CRLF.
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn align_base_to_current_eol(base: Vec<u8>, current: Option<&[u8]>) -> Vec<u8> {
    let Some(current) = current else {
        return base;
    };
    if base.contains(&b'\r') || !base.contains(&b'\n') {
        return base;
    }
    let mut newlines = 0usize;
    for (idx, byte) in current.iter().enumerate() {
        if *byte == b'\n' {
            if idx == 0 || current[idx - 1] != b'\r' {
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

fn hunk_index_action(
    cwd: &Path,
    raw_path: &str,
    base_ref: &str,
    expected_hash: &str,
    hunk: AcpHunkRange,
    stage: bool,
) -> Result<GitHunkActionResult, String> {
    let status = inspect_status_inner(cwd, false, false);
    if !status.available {
        let reason = match status.reason.as_deref() {
            Some("not_git_repo") => "not_git_repo",
            Some("bare_repo") => "bare_repo",
            Some("git_missing") => "git_missing",
            _ => "read_failed",
        };
        return Ok(hunk_outcome("unavailable", Some(reason), raw_path.to_owned(), None));
    }
    let root_path = match delivery_root(&status) {
        Ok(root) => root.to_path_buf(),
        Err(_) => return Ok(hunk_outcome("unavailable", Some("not_git_repo"), raw_path.to_owned(), None)),
    };
    let canonical_dir = match safe_fs::canonical_root(cwd) {
        Ok(dir) => dir,
        Err(_) => return Ok(hunk_outcome("unavailable", Some("outside"), raw_path.to_owned(), None)),
    };
    let normalized = raw_path.trim().replace('\\', "/");
    if normalized.is_empty() || Path::new(&normalized).is_absolute() || normalized.contains('\0') {
        return Ok(hunk_outcome("unavailable", Some("outside"), raw_path.to_owned(), None));
    }
    if !Path::new(&normalized)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return Ok(hunk_outcome("unavailable", Some("outside"), raw_path.to_owned(), None));
    }
    let abs = root_path.join(&normalized);
    if std::fs::symlink_metadata(&abs).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Ok(hunk_outcome("unavailable", Some("symlink"), normalized, None));
    }
    if safe_fs::is_protected(&abs, &safe_fs::protected_roots()) {
        return Ok(hunk_outcome("unavailable", Some("outside"), normalized, None));
    }
    match safe_fs::resolve_target(&canonical_dir, &abs, Expect::FileOrNew) {
        Ok(Resolved::Inside(_)) => {}
        Ok(Resolved::Outside(_)) => return Ok(hunk_outcome("unavailable", Some("outside"), normalized, None)),
        Err(_) => return Ok(hunk_outcome("unavailable", Some("unsupported_path"), normalized, None)),
    }
    match safe_fs::resolve_target(&root_path, &abs, Expect::FileOrNew) {
        Ok(Resolved::Inside(_)) => {}
        Ok(Resolved::Outside(_)) => return Ok(hunk_outcome("unavailable", Some("outside"), normalized, None)),
        Err(_) => return Ok(hunk_outcome("unavailable", Some("unsupported_path"), normalized, None)),
    }

    let mut head = match read_head_blob_and_mode(&root_path, &normalized) {
        Ok(value) => value,
        Err(reason) => return Ok(hunk_outcome("unavailable", Some(reason), normalized, None)),
    };
    if head.is_none() {
        // Match `checkpoint::load_review("worktree", ..)`: resolve HEAD from `old_path` on rename/copy.
        let wt = crate::acp::worktree_diff::local_worktree_changes(cwd);
        if let Some(old_path) = wt
            .files
            .iter()
            .find(|entry| entry.path == normalized)
            .and_then(|entry| entry.old_path.as_deref())
        {
            head = match read_head_blob_and_mode(&root_path, old_path) {
                Ok(value) => value,
                Err(reason) => return Ok(hunk_outcome("unavailable", Some(reason), normalized, None)),
            };
        }
    }
    let index = match read_index_blob(&root_path, &normalized) {
        Ok(value) => value,
        Err(reason) => return Ok(hunk_outcome("unavailable", Some(reason), normalized, None)),
    };
    let current = match safe_fs::read_regular_bytes(&abs, MAX_HUNK_FILE_BYTES) {
        Ok(bytes) => bytes,
        Err(refusal) => {
            let reason = match refusal {
                safe_fs::ReadRefusal::Symlink => "symlink",
                safe_fs::ReadRefusal::NotFile => "unsupported_path",
                safe_fs::ReadRefusal::TooLarge => "too_large",
                safe_fs::ReadRefusal::Failed => "read_failed",
            };
            return Ok(hunk_outcome("unavailable", Some(reason), normalized, None));
        }
    };
    if head.is_none() && current.is_none() {
        return Ok(hunk_outcome("unavailable", Some("not_found"), normalized, None));
    }
    let head_oid = head.as_ref().map(|entry| entry.oid.as_str()).unwrap_or(ABSENT);
    if head_oid != base_ref {
        return Ok(hunk_outcome("conflict", Some("base_changed"), normalized, None));
    }
    if hash_bytes_or_absent(current.as_deref()) != expected_hash {
        return Ok(hunk_outcome("conflict", Some("file_changed"), normalized, None));
    }

    let head_bytes = head.as_ref().map(|entry| entry.bytes.as_slice());
    let index_bytes = index.as_ref().map(|(_, b)| b.as_slice());
    for side in [head_bytes, index_bytes, current.as_deref()].into_iter().flatten() {
        if side.contains(&0) {
            return Ok(hunk_outcome("unavailable", Some("binary"), normalized, None));
        }
        if std::str::from_utf8(side).is_err() {
            return Ok(hunk_outcome("unavailable", Some("not_utf8"), normalized, None));
        }
    }

    let file_mode = index
        .as_ref()
        .map(|(m, _)| m.as_str())
        .or_else(|| head.as_ref().map(|entry| entry.mode.as_str()))
        .unwrap_or("100644");

    // Align base to current EOL so hunk line numbers match what `review_file_diff` presented.
    let aligned_base = head_bytes
        .map(|b| align_base_to_current_eol(b.to_vec(), current.as_deref()))
        .unwrap_or_default();
    let current_slice = current.as_deref().unwrap_or_default();

    if stage {
        let index_matches_head = match (index_bytes, head_bytes) {
            (Some(i), Some(h)) => i == h,
            (None, None) => true,
            _ => false,
        };
        if index_matches_head {
            let Some(next) = checkpoint::apply_hunk(&aligned_base, current_slice, hunk) else {
                return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
            };
            if current.is_none() && next.is_empty() {
                remove_from_index(&root_path, &normalized)?;
            } else {
                let to_store = align_lf_if_needed(next, head_bytes);
                write_blob_to_index(&root_path, &normalized, file_mode, &to_store)?;
            }
        } else {
            // Partially staged file: apply only this hunk onto the index via `git apply --cached`.
            let patch_base = align_lf_if_needed(aligned_base, index_bytes);
            let patch_curr = align_lf_if_needed(current_slice.to_vec(), index_bytes);
            let Some((patch, zero_ctx)) = build_single_hunk_patch(&normalized, &patch_base, &patch_curr, hunk) else {
                return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
            };
            let args: Vec<&str> = if zero_ctx {
                vec!["apply", "--cached", "--unidiff-zero", "-"]
            } else {
                vec!["apply", "--cached", "-"]
            };
            let applied = run_git_cmd_with_stdin(&root_path, &args, false, &patch)?;
            if !applied.success {
                return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
            }
        }
    } else {
        // Unstage one hunk.
        let index_matches_head = match (index_bytes, head_bytes) {
            (Some(i), Some(h)) => i == h,
            (None, None) => true,
            _ => false,
        };
        if index_matches_head {
            return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
        }
        let current_for_index = align_lf_if_needed(current_slice.to_vec(), index_bytes.or(head_bytes));
        let index_matches_current = match (index_bytes, current.as_ref()) {
            (Some(i), Some(_)) => i == current_for_index.as_slice(),
            (None, None) => true,
            _ => false,
        };
        if index_matches_current {
            if current.is_none() {
                // Whole file deletion was staged; unstaging restores HEAD into index.
                if let Some(entry) = &head {
                    let cacheinfo = format!("{},{},{}", entry.mode, entry.oid, normalized);
                    let updated = run_git_cmd(&root_path, &["update-index", "--add", "--cacheinfo", &cacheinfo], false)?;
                    if !updated.success {
                        return Err(updated.combined_error("恢复暂存区条目失败"));
                    }
                }
            } else {
                let Some(next) = checkpoint::splice_hunk(&aligned_base, current_slice, hunk) else {
                    return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
                };
                if head.is_none() && next.is_empty() {
                    remove_from_index(&root_path, &normalized)?;
                } else {
                    let to_store = align_lf_if_needed(next, head_bytes);
                    write_blob_to_index(&root_path, &normalized, file_mode, &to_store)?;
                }
            }
        } else {
            // Partially staged file: reverse-apply just this hunk from the index.
            let patch_base = align_lf_if_needed(aligned_base, index_bytes);
            let patch_curr = align_lf_if_needed(current_slice.to_vec(), index_bytes);
            let Some((patch, zero_ctx)) = build_single_hunk_patch(&normalized, &patch_base, &patch_curr, hunk) else {
                return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
            };
            let args: Vec<&str> = if zero_ctx {
                vec!["apply", "--cached", "--reverse", "--unidiff-zero", "-"]
            } else {
                vec!["apply", "--cached", "--reverse", "-"]
            };
            let reversed = run_git_cmd_with_stdin(&root_path, &args, false, &patch)?;
            if !reversed.success {
                return Ok(hunk_outcome("conflict", Some("hunk_mismatch"), normalized, None));
            }
        }
    }

    Ok(hunk_outcome("applied", None, normalized, Some(inspect_status(cwd))))
}

/// Safely stage one reviewed worktree hunk into `.git/index`, refusing if HEAD or the file on disk
/// changed since the diff was reviewed (R3).
pub fn stage_hunk(
    cwd: &Path,
    path: &str,
    base_ref: &str,
    expected_hash: &str,
    hunk: AcpHunkRange,
) -> Result<GitHunkActionResult, String> {
    hunk_index_action(cwd, path, base_ref, expected_hash, hunk, true)
}

/// Safely unstage one reviewed worktree hunk from `.git/index`, refusing if HEAD or the file on disk
/// changed since the diff was reviewed (R3).
pub fn unstage_hunk(
    cwd: &Path,
    path: &str,
    base_ref: &str,
    expected_hash: &str,
    hunk: AcpHunkRange,
) -> Result<GitHunkActionResult, String> {
    hunk_index_action(cwd, path, base_ref, expected_hash, hunk, false)
}

fn infer_commit_type(files: &[String], all_added: bool) -> &'static str {
    if files.is_empty() {
        return "chore";
    }
    let is_doc = |p: &str| {
        let lower = p.to_ascii_lowercase();
        lower.ends_with(".md")
            || lower.ends_with(".mdx")
            || lower.ends_with(".txt")
            || lower.starts_with("docs/")
            || lower.contains("/docs/")
    };
    if files.iter().all(|p| is_doc(p)) {
        return "docs";
    }
    let is_test = |p: &str| {
        let lower = p.to_ascii_lowercase();
        lower.starts_with("tests/")
            || lower.contains("/tests/")
            || lower.contains(".test.")
            || lower.contains(".spec.")
            || lower.ends_with("_test.rs")
    };
    if files.iter().all(|p| is_test(p)) {
        return "test";
    }
    let is_style = |p: &str| {
        let lower = p.to_ascii_lowercase();
        lower.ends_with(".css") || lower.ends_with(".scss") || lower.ends_with(".less")
    };
    if files.iter().all(|p| is_style(p)) {
        return "style";
    }
    let is_config = |p: &str| {
        let lower = p.to_ascii_lowercase();
        lower.ends_with(".toml")
            || lower.ends_with(".json")
            || lower.ends_with(".yml")
            || lower.ends_with(".yaml")
            || lower.ends_with(".lock")
            || lower.starts_with(".github/")
    };
    if files.iter().all(|p| is_config(p)) {
        return "chore";
    }
    if all_added {
        "feat"
    } else {
        "fix"
    }
}

fn infer_scope(files: &[String]) -> Option<String> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for path in files {
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        let candidate = match parts.as_slice() {
            ["src", "features", feature, ..] => *feature,
            ["src-tauri", "src", module, ..] => module.trim_end_matches(".rs"),
            ["src", module, ..] => module.trim_end_matches(".ts").trim_end_matches(".tsx"),
            [top, ..] if parts.len() > 1 => *top,
            _ => continue,
        };
        if !candidate.is_empty() && candidate.len() <= 24 {
            *counts.entry(candidate.to_owned()).or_insert(0) += 1;
        }
    }
    counts
        .into_iter()
        .max_by_key(|(_, count)| *count)
        .map(|(scope, _)| scope)
}

fn parse_numstat(output: &str) -> (u64, u64) {
    let mut added = 0u64;
    let mut removed = 0u64;
    for line in output.lines() {
        let mut parts = line.split('\t');
        let a = parts.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let r = parts.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        added += a;
        removed += r;
    }
    (added, removed)
}

/// Generate a structured commit draft locally from Git diff statistics (zero
/// external API key required), plus an optional prompt to hand to the active
/// session Agent for refinement.
pub fn draft_commit_message(cwd: &Path) -> Result<GitCommitDraft, String> {
    let status = inspect_status(cwd);
    ensure_available(&status)?;

    let use_staged = !status.staged_files.is_empty();
    let mut files: Vec<String> = Vec::new();
    let mut all_added = true;

    if use_staged {
        for f in &status.staged_files {
            files.push(f.path.clone());
            if f.code != "A" {
                all_added = false;
            }
        }
    } else {
        for f in &status.unstaged_files {
            files.push(f.path.clone());
            all_added = false;
        }
        for f in &status.untracked_files {
            files.push(f.path.clone());
        }
    }

    let numstat_args: &[&str] = if use_staged {
        &["diff", "--cached", "--numstat"]
    } else {
        &["diff", "--numstat"]
    };
    let (added, removed) = run_git_cmd(cwd, numstat_args, true)
        .ok()
        .filter(|o| o.success)
        .map(|o| parse_numstat(&o.stdout_text()))
        .unwrap_or((0, 0));

    let kind = infer_commit_type(&files, all_added && !files.is_empty());
    let scope = infer_scope(&files);
    let file_count = files.len();

    let summary = if file_count == 0 {
        "update workspace changes".to_owned()
    } else if file_count == 1 {
        let name = Path::new(&files[0])
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&files[0]);
        if all_added {
            format!("add {name}")
        } else {
            format!("update {name}")
        }
    } else {
        format!("update {file_count} files")
    };

    let title = match scope {
        Some(s) => format!("{kind}({s}): {summary}"),
        None => format!("{kind}: {summary}"),
    };

    let mut body_lines = Vec::new();
    if file_count > 0 {
        body_lines.push(format!(
            "Changes ({file_count} files, +{added} / -{removed}):"
        ));
        for path in files.iter().take(12) {
            body_lines.push(format!("- {path}"));
        }
        if file_count > 12 {
            body_lines.push(format!("- ... and {} more files", file_count - 12));
        }
    }
    let body = body_lines.join("\n");

    let file_list_preview = files
        .iter()
        .take(20)
        .map(|f| format!("- {f}"))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt_for_agent = format!(
        "请根据当前 Git 变更（{}，共 {} 个文件，+{} / -{} 行）生成或润色一条精准的 Conventional Commit 提交说明（第一行为简明标题，空一行后附要点正文），直接返回提交说明文本供我审核后提交：\n{}\n\n当前草稿：\n{}\n{}",
        if use_staged { "已暂存变更" } else { "工作区变更" },
        file_count,
        added,
        removed,
        file_list_preview,
        title,
        body
    );

    Ok(GitCommitDraft {
        title,
        body,
        prompt_for_agent,
    })
}

/// Commit staged changes (or stage all first when `request.stage_all` is true).
pub fn commit(cwd: &Path, request: &GitCommitRequest) -> Result<GitCommitResult, String> {
    let title = request.title.trim();
    if title.is_empty() {
        return Err("提交标题不能为空".into());
    }
    let mut status = inspect_status_inner(cwd, false, request.stage_all);
    ensure_available(&status)?;
    if !status.conflicted_files.is_empty() {
        return Err(format!(
            "存在未解决的冲突文件（{} 个），请先解决冲突后再提交",
            status.conflicted_files.len()
        ));
    }

    if request.stage_all {
        check_revision(&status, true, request.expected_revision.as_deref())?;
        let added = run_git_cmd(cwd, &["add", "-A"], false)?;
        if !added.success {
            return Err(added.combined_error("暂存文件失败"));
        }
        let head = status.head_oid;
        status = inspect_status_inner(cwd, false, false);
        ensure_available(&status)?;
        if status.index_revision.is_none() || status.head_oid != head
            || !status.conflicted_files.is_empty() || !status.unstaged_files.is_empty()
            || !status.untracked_files.is_empty()
        {
            return Err("暂存后 Git 状态发生变化，请刷新并重新确认。".into());
        }
    } else {
        check_revision(&status, false, request.expected_revision.as_deref())?;
    }

    if status.staged_files.is_empty() {
        return Err("没有已暂存的变更可供提交".into());
    }

    let body = request
        .body
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty());
    let out = match body {
        Some(body_text) => run_git_cmd(cwd, &["commit", "-m", title, "-m", body_text], false)?,
        None => run_git_cmd(cwd, &["commit", "-m", title], false)?,
    };
    if !out.success {
        return Err(out.combined_error("Git 提交失败"));
    }

    let updated = inspect_status(cwd);
    let oid = updated.head_oid.clone().unwrap_or_default();
    let short_oid = oid.chars().take(7).collect::<String>();
    Ok(GitCommitResult {
        oid,
        short_oid,
        title: title.to_owned(),
        status: updated,
    })
}

fn collect_conflicted_files(dir: &Path) -> Vec<String> {
    let mut files = BTreeSet::new();
    if let Ok(out) = run_git_cmd(dir, &["diff", "--name-only", "--diff-filter=U"], true) {
        if out.success {
            for line in out.stdout_text().lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    files.insert(trimmed.to_owned());
                }
            }
        }
    }
    if files.is_empty() {
        let st = inspect_status(dir);
        for f in st.conflicted_files {
            files.insert(f);
        }
    }
    files.into_iter().collect()
}

fn build_conflict_handoff_prompt(
    mode: GitMergeMode,
    source_branch: &str,
    target_branch: &str,
    conflicted_files: &[String],
) -> String {
    let op_name = match mode {
        GitMergeMode::Merge => "合并 (merge)",
        GitMergeMode::Squash => "压缩合并 (squash merge)",
        GitMergeMode::Rebase => "变基 (rebase)",
    };
    let list = conflicted_files
        .iter()
        .map(|f| format!("- {f}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "将分支 `{source_branch}` {op_name}至 `{target_branch}` 时发生冲突。当前冲突状态已保留在工作区，请检查并协助解决以下冲突文件，确认无冲突标记并运行必要检查后告知我：\n{list}"
    )
}

fn validate_branch_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.chars().any(char::is_whitespace) {
        return Err("目标分支名称无效".into());
    }
    Ok(trimmed.to_owned())
}

/// Merge (regular or squash) or rebase a worktree branch back to its target
/// base branch. On conflict, automatically aborts to keep the target repository
/// clean unless `request.keep_conflicts` is explicitly true (secondary action).
pub fn merge_worktree(
    cwd: &Path,
    request: &GitMergeWorktreeRequest,
) -> Result<GitMergeWorktreeResult, String> {
    let status = inspect_status(cwd);
    ensure_available(&status)?;

    if status.in_progress_op.is_some() {
        return Err("当前工作区存在未完成的 merge/rebase/cherry-pick 操作，请先处理".into());
    }
    if status.detached_head {
        return Err("当前处于分离头指针 (detached HEAD) 状态，无法执行合并或变基".into());
    }
    let source_branch = status
        .branch
        .clone()
        .ok_or_else(|| "无法确定当前分支名".to_string())?;
    let target_branch = match &request.target_branch {
        Some(explicit) => validate_branch_name(explicit)?,
        None => status
            .default_base_branch
            .clone()
            .ok_or_else(|| "无法识别目标基线分支，请手动指定".to_string())?,
    };
    if source_branch == target_branch {
        return Err(format!("当前已在目标分支 `{target_branch}` 上，无需合并"));
    }

    if !status.staged_files.is_empty()
        || !status.unstaged_files.is_empty()
        || !status.conflicted_files.is_empty()
    {
        return Err("当前工作区存在未提交变更，请先提交或暂存后再执行合并/变基".into());
    }

    // Rebase runs directly inside the worktree (`cwd`).
    if request.mode == GitMergeMode::Rebase {
        let out = run_git_cmd(cwd, &["rebase", &target_branch], false)?;
        if out.success {
            let updated = inspect_status(cwd);
            return Ok(GitMergeWorktreeResult {
                outcome: GitMergeOutcome::Rebased,
                mode: request.mode,
                source_branch: source_branch.clone(),
                target_branch: target_branch.clone(),
                conflicted_files: Vec::new(),
                conflict_directory: None,
                aborted: false,
                agent_handoff_prompt: None,
                message: format!("已将 `{source_branch}` 变基至 `{target_branch}`"),
                status: updated,
            });
        }

        let conflicted = collect_conflicted_files(cwd);
        if conflicted.is_empty() {
            let _ = run_git_cmd(cwd, &["rebase", "--abort"], false);
            return Err(out.combined_error("Git rebase 失败"));
        }
        let prompt = build_conflict_handoff_prompt(
            request.mode,
            &source_branch,
            &target_branch,
            &conflicted,
        );
        if !request.keep_conflicts {
            let _ = run_git_cmd(cwd, &["rebase", "--abort"], false);
            let updated = inspect_status(cwd);
            return Ok(GitMergeWorktreeResult {
                outcome: GitMergeOutcome::ConflictAborted,
                mode: request.mode,
                source_branch,
                target_branch,
                conflicted_files: conflicted,
                conflict_directory: None,
                aborted: true,
                agent_handoff_prompt: Some(prompt),
                message: "变基遇到冲突，已自动安全中止以保持工作树干净".into(),
                status: updated,
            });
        }
        let updated = inspect_status(cwd);
        return Ok(GitMergeWorktreeResult {
            outcome: GitMergeOutcome::ConflictKept,
            mode: request.mode,
            source_branch,
            target_branch,
            conflicted_files: conflicted,
            conflict_directory: Some(crate::safe_fs::display(cwd)),
            aborted: false,
            agent_handoff_prompt: Some(prompt),
            message: "已保留变基冲突状态，可交由当前 Agent 协助解决".into(),
            status: updated,
        });
    }

    // Merge / Squash:
    // If the user explicitly chose the secondary action `keep_conflicts = true` in a
    // linked worktree, run `git merge <target_branch>` inside the worktree itself so
    // `main_checkout` stays 100% clean while conflict markers land inside the active
    // Agent's workspace where it has write permissions.
    if request.keep_conflicts && status.is_linked_worktree {
        let out = run_git_cmd(cwd, &["merge", "--no-ff", &target_branch], false)?;
        if out.success {
            let updated = inspect_status(cwd);
            return Ok(GitMergeWorktreeResult {
                outcome: GitMergeOutcome::Merged,
                mode: request.mode,
                source_branch: source_branch.clone(),
                target_branch: target_branch.clone(),
                conflicted_files: Vec::new(),
                conflict_directory: None,
                aborted: false,
                agent_handoff_prompt: None,
                message: format!("已将 `{target_branch}` 合并入当前工作树 `{source_branch}`，未发现冲突"),
                status: updated,
            });
        }
        let conflicted = collect_conflicted_files(cwd);
        if conflicted.is_empty() {
            let _ = run_git_cmd(cwd, &["merge", "--abort"], false);
            return Err(out.combined_error("合并目标分支失败"));
        }
        let prompt = build_conflict_handoff_prompt(
            request.mode,
            &source_branch,
            &target_branch,
            &conflicted,
        );
        let updated = inspect_status(cwd);
        return Ok(GitMergeWorktreeResult {
            outcome: GitMergeOutcome::ConflictKept,
            mode: request.mode,
            source_branch,
            target_branch,
            conflicted_files: conflicted,
            conflict_directory: Some(crate::safe_fs::display(cwd)),
            aborted: false,
            agent_handoff_prompt: Some(prompt),
            message: "已在当前工作树保留合并冲突状态（主仓库保持干净），可交由当前 Agent 协助解决".into(),
            status: updated,
        });
    }

    // Standard Merge / Squash into `target_branch` on `main_checkout` (or `cwd` if not linked worktree).
    let target_dir = if let Some(main_dir) = &status.main_checkout {
        PathBuf::from(main_dir)
    } else {
        cwd.to_path_buf()
    };

    let target_status = inspect_status(&target_dir);
    ensure_available(&target_status)?;
    if target_status.in_progress_op.is_some() {
        return Err("目标主仓库存在未完成的 merge/rebase 操作，请先处理".into());
    }
    if !target_status.staged_files.is_empty()
        || !target_status.unstaged_files.is_empty()
        || !target_status.conflicted_files.is_empty()
    {
        return Err("目标主仓库存在未提交修改，为保护代码已中止合并，请先清理主仓库".into());
    }

    let previous_target_branch = target_status.branch.clone();
    let switched_branch = previous_target_branch.as_deref() != Some(target_branch.as_str());
    if switched_branch {
        let checkout = run_git_cmd(&target_dir, &["checkout", &target_branch], false)?;
        if !checkout.success {
            return Err(checkout.combined_error(&format!("无法切换主仓库至目标分支 `{target_branch}`")));
        }
    }

    let merge_out = match request.mode {
        GitMergeMode::Merge => {
            let msg = format!("Merge branch '{source_branch}' into {target_branch}");
            run_git_cmd(&target_dir, &["merge", "--no-ff", "-m", &msg, &source_branch], false)?
        }
        GitMergeMode::Squash => run_git_cmd(&target_dir, &["merge", "--squash", &source_branch], false)?,
        GitMergeMode::Rebase => unreachable!(),
    };

    if !merge_out.success {
        let conflicted = collect_conflicted_files(&target_dir);
        if conflicted.is_empty() {
            let _ = run_git_cmd(&target_dir, &["merge", "--abort"], false);
            if request.mode == GitMergeMode::Squash {
                let _ = run_git_cmd(&target_dir, &["reset", "--merge"], false);
            }
            if switched_branch {
                if let Some(prev) = &previous_target_branch {
                    let _ = run_git_cmd(&target_dir, &["checkout", prev], false);
                }
            }
            return Err(merge_out.combined_error("Git 合并失败"));
        }

        let prompt = build_conflict_handoff_prompt(
            request.mode,
            &source_branch,
            &target_branch,
            &conflicted,
        );

        if !request.keep_conflicts {
            if request.mode == GitMergeMode::Merge {
                let _ = run_git_cmd(&target_dir, &["merge", "--abort"], false);
            } else {
                // `git merge --squash` does not write MERGE_HEAD, so reset index & tree cleanly
                // back to HEAD (safe because we verified target_dir had zero uncommitted files).
                let _ = run_git_cmd(&target_dir, &["reset", "--hard", "HEAD"], false);
            }
            if switched_branch {
                if let Some(prev) = &previous_target_branch {
                    let _ = run_git_cmd(&target_dir, &["checkout", prev], false);
                }
            }
            let updated = inspect_status(cwd);
            return Ok(GitMergeWorktreeResult {
                outcome: GitMergeOutcome::ConflictAborted,
                mode: request.mode,
                source_branch,
                target_branch,
                conflicted_files: conflicted,
                conflict_directory: None,
                aborted: true,
                agent_handoff_prompt: Some(prompt),
                message: "合并遇到冲突，已自动安全中止并保持目标主分支干净".into(),
                status: updated,
            });
        }

        let updated = inspect_status(cwd);
        return Ok(GitMergeWorktreeResult {
            outcome: GitMergeOutcome::ConflictKept,
            mode: request.mode,
            source_branch,
            target_branch,
            conflicted_files: conflicted,
            conflict_directory: Some(crate::safe_fs::display(&target_dir)),
            aborted: false,
            agent_handoff_prompt: Some(prompt),
            message: "已保留合并冲突状态，可交由当前 Agent 协助解决".into(),
            status: updated,
        });
    }

    if request.mode == GitMergeMode::Squash {
        let squash_msg = request
            .squash_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Squash merge '{source_branch}' into {target_branch}"));
        let post_squash = inspect_status(&target_dir);
        if !post_squash.staged_files.is_empty() {
            let commit_out = run_git_cmd(&target_dir, &["commit", "-m", &squash_msg], false)?;
            if !commit_out.success {
                let _ = run_git_cmd(&target_dir, &["reset", "--hard", "HEAD"], false);
                if switched_branch {
                    if let Some(prev) = &previous_target_branch {
                        let _ = run_git_cmd(&target_dir, &["checkout", prev], false);
                    }
                }
                return Err(commit_out.combined_error("Squash 提交失败"));
            }
        }
    }

    let updated = inspect_status(cwd);
    Ok(GitMergeWorktreeResult {
        outcome: GitMergeOutcome::Merged,
        mode: request.mode,
        source_branch: source_branch.clone(),
        target_branch: target_branch.clone(),
        conflicted_files: Vec::new(),
        conflict_directory: None,
        aborted: false,
        agent_handoff_prompt: None,
        message: if request.mode == GitMergeMode::Squash {
            format!("已将 `{source_branch}` 压缩合并至 `{target_branch}`")
        } else {
            format!("已将 `{source_branch}` 合并至 `{target_branch}`")
        },
        status: updated,
    })
}

/// Push the current branch to its remote safely.
/// Strictly refuses force-push (`--force` / `-f` / `+refspec`) and non-fast-forward overwrites.
pub fn push(cwd: &Path, request: &GitPushRequest) -> Result<GitPushResult, String> {
    let status = inspect_status(cwd);
    ensure_available(&status)?;

    if status.detached_head {
        return Err("当前处于分离头指针 (detached HEAD) 状态，无法推送".into());
    }
    let branch = status
        .branch
        .clone()
        .ok_or_else(|| "无法确定当前分支名".to_string())?;
    if branch.starts_with('+') || branch.starts_with('-') {
        return Err("分支名称无效，已拒绝推送".into());
    }

    let remote = match &request.remote {
        Some(r) => {
            let trimmed = r.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return Err("远端名称无效".into());
            }
            trimmed.to_owned()
        }
        None => status
            .remote_name
            .clone()
            .ok_or_else(|| "当前仓库未配置远端 (origin)，请先添加 Git 远端后再推送".to_string())?,
    };

    if status.behind > 0 {
        return Err(format!(
            "当前分支落后远端 {} 个提交，禁止覆盖推送；请先拉取或变基后再推送",
            status.behind
        ));
    }

    let need_upstream = request.set_upstream || status.upstream.is_none();
    let refspec = format!("refs/heads/{branch}");
    let out = if need_upstream {
        run_git_cmd(cwd, &["push", "--set-upstream", &remote, &refspec], false)?
    } else {
        run_git_cmd(cwd, &["push", &remote, &refspec], false)?
    };
    if !out.success {
        return Err(out.combined_error("Git 推送失败（请检查远端权限或先拉取远端更新）"));
    }

    let updated = inspect_status(cwd);
    let output_text = {
        let s = out.stdout_text().trim().to_owned();
        let e = out.stderr_text().trim().to_owned();
        if !s.is_empty() && !e.is_empty() {
            format!("{s}\n{e}")
        } else if !s.is_empty() {
            s
        } else {
            e
        }
    };

    Ok(GitPushResult {
        remote,
        branch,
        upstream: updated.upstream.clone(),
        remote_url: updated.remote_url.clone(),
        web_pr_url: updated.web_pr_url.clone(),
        output: output_text,
        status: updated,
    })
}

fn extract_first_http_url(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        let trimmed = token.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | '"' | '\'' | ',' | ';'));
        if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
            return Some(trimmed.to_owned());
        }
    }
    None
}

/// Create a Pull Request / Merge Request using `gh` or `glab` when available,
/// or gracefully degrade to a remote web PR creation URL when neither CLI is installed.
pub fn create_pr(cwd: &Path, request: &GitCreatePrRequest) -> Result<GitCreatePrResult, String> {
    let title = request.title.trim();
    if title.is_empty() {
        return Err("PR 标题不能为空".into());
    }
    let status = inspect_status(cwd);
    ensure_available(&status)?;

    if status.detached_head {
        return Err("当前处于分离头指针状态，无法创建 PR".into());
    }
    let branch = status
        .branch
        .clone()
        .ok_or_else(|| "无法确定当前分支名".to_string())?;
    let base_branch = request
        .base_branch
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_owned)
        .or_else(|| status.default_base_branch.clone());

    let fallback_web_url = status
        .remote_url
        .as_deref()
        .and_then(|url| build_web_pr_url(url, &branch, base_branch.as_deref()));

    let Some((cli_kind, cli_bin)) = find_pr_cli(status.remote_url.as_deref()) else {
        return Ok(GitCreatePrResult {
            created: false,
            cli_used: None,
            pr_url: None,
            fallback_web_url,
            branch,
            message: "本机未检测到 gh / glab CLI，已降级为远端 Web PR 链接".into(),
        });
    };

    let body = request.body.as_deref().unwrap_or("").trim();
    let out = match cli_kind {
        GitPrCliKind::Gh => {
            let mut args: Vec<&str> = vec!["pr", "create", "--title", title, "--body", body];
            if let Some(base) = base_branch.as_deref() {
                args.push("--base");
                args.push(base);
            }
            if request.draft {
                args.push("--draft");
            }
            run_program(&cli_bin, cwd, &args, false)?
        }
        GitPrCliKind::Glab => {
            let mut args: Vec<&str> = vec![
                "mr",
                "create",
                "--title",
                title,
                "--description",
                body,
                "--yes",
            ];
            if let Some(base) = base_branch.as_deref() {
                args.push("--target-branch");
                args.push(base);
            }
            if request.draft {
                args.push("--draft");
            }
            run_program(&cli_bin, cwd, &args, false)?
        }
    };

    if !out.success {
        return Err(out.combined_error("创建 PR/MR 失败"));
    }

    let stdout = out.stdout_text();
    let stderr = out.stderr_text();
    let pr_url = extract_first_http_url(&stdout).or_else(|| extract_first_http_url(&stderr));

    Ok(GitCreatePrResult {
        created: true,
        cli_used: Some(cli_kind),
        pr_url,
        fallback_web_url,
        branch,
        message: "已通过 CLI 创建 PR/MR".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let out = run_git_cmd(dir, args, false).unwrap();
        assert!(
            out.success,
            "git {:?} failed in {}: stdout={}, stderr={}",
            args,
            dir.display(),
            out.stdout_text(),
            out.stderr_text()
        );
    }

    fn init_repo(dir: &Path) {
        git(dir, &["init", "-b", "main"]);
        git(dir, &["config", "user.name", "Cliora Test"]);
        git(dir, &["config", "user.email", "test@cliora.local"]);
        std::fs::write(dir.join("README.md"), "# demo\nline2\n").unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-m", "chore: initial commit"]);
    }

    #[test]
    fn non_git_and_bare_repo_report_unavailable_cleanly() {
        let plain = tempfile::tempdir().unwrap();
        let st = inspect_status(plain.path());
        assert!(!st.available);
        assert_eq!(st.reason.as_deref(), Some("not_git_repo"));

        let bare = tempfile::tempdir().unwrap();
        git(bare.path(), &["init", "--bare"]);
        let bare_st = inspect_status(bare.path());
        assert!(!bare_st.available);
        assert_eq!(bare_st.reason.as_deref(), Some("bare_repo"));
    }

    #[test]
    fn nested_session_uses_literal_repo_paths_in_both_directions() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        init_repo(root);
        let child = root.join("mobile-app");
        std::fs::create_dir(&child).unwrap();
        std::fs::write(child.join("README.md"), "nested").unwrap();
        git(root, &["add", "-A"]);
        git(root, &["commit", "-m", "nested project"]);
        std::fs::write(root.join("README.md"), "root edit").unwrap();
        std::fs::write(child.join("README.md"), "nested edit").unwrap();
        let root_file = ["README.md".to_owned()];
        let nested_file = ["mobile-app/README.md".to_owned()];
        let staged = stage_files(&child, Some(&root_file), None).unwrap();
        assert_eq!(staged.staged_files.len(), 1);
        assert_eq!(staged.staged_files[0].path, root_file[0]);
        assert_eq!(staged.unstaged_files[0].path, nested_file[0]);
        stage_files(&child, Some(&nested_file), None).unwrap();
        let remaining = unstage_files(&child, Some(&root_file)).unwrap();
        assert_eq!(remaining.staged_files.len(), 1);
        assert_eq!(remaining.staged_files[0].path, nested_file[0]);
        assert_eq!(remaining.unstaged_files[0].path, root_file[0]);
        assert!(stage_files(&child, Some(&[".".to_owned()]), None).is_err());
    }

    #[test]
    fn unborn_index_preserves_spaces_and_literal_pathspecs_from_subdirectories() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        git(root, &["init", "-b", "main"]);
        let child = root.join("app");
        std::fs::create_dir(&child).unwrap();
        for name in [" [ab].txt", " a.txt", "[ab].txt", "app/nested.txt"] {
            std::fs::write(root.join(name), name).unwrap();
        }
        let literal = [" [ab].txt".to_owned()];
        let staged = stage_files(&child, Some(&literal), None).unwrap();
        assert_eq!(staged.staged_files.len(), 1);
        assert_eq!(staged.staged_files[0].path, literal[0]);
        git(root, &["add", "-A"]);
        let left = unstage_files(&child, Some(&literal)).unwrap();
        assert_eq!(left.untracked_files.len(), 1);
        assert_eq!(left.untracked_files[0].path, literal[0]);
        assert!(unstage_files(&child, None).unwrap().staged_files.is_empty());
    }

    #[test]
    fn stage_all_preserves_unmerged_index_after_stash_conflict() {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path();
        init_repo(dir);
        let file = dir.join("README.md");
        std::fs::write(&file, "stashed\n").unwrap();
        git(dir, &["stash", "push"]);
        std::fs::write(&file, "upstream\n").unwrap();
        git(dir, &["commit", "-am", "upstream"]);
        assert!(!run_git_cmd(dir, &["stash", "apply"], false).unwrap().success);
        std::fs::write(dir.join("other.txt"), "normal").unwrap();
        let before = inspect_status(dir);
        assert!(before.in_progress_op.is_none());
        assert_eq!(before.conflicted_files, ["README.md"]);
        assert_eq!(before.untracked_files.len(), 1);
        assert!(before.worktree_revision.is_none());
        std::fs::write(&file, "not reviewed").unwrap();
        let error = stage_files(dir, None, before.worktree_revision.as_deref()).unwrap_err();
        assert!(error.contains("冲突"));
        let after = inspect_status(dir);
        assert_eq!(before.index_revision, after.index_revision);
        assert_eq!(before.conflicted_files, after.conflicted_files);
        assert!(after.staged_files.is_empty());
    }

    #[test]
    fn review_detects_same_path_same_status_content_replacement_before_writing() {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path();
        init_repo(dir);
        let file = dir.join("README.md");
        std::fs::write(&file, "draft A").unwrap();
        let first = inspect_status(dir);
        std::fs::write(&file, "draft B").unwrap();
        assert!(stage_files(dir, None, first.worktree_revision.as_deref()).is_err());
        assert!(inspect_status(dir).staged_files.is_empty());
        git(dir, &["add", "README.md"]);
        let reviewed = inspect_status(dir);
        std::fs::write(&file, "draft C").unwrap();
        git(dir, &["add", "README.md"]);
        assert_eq!(reviewed.staged_files, inspect_status(dir).staged_files);
        let request = GitCommitRequest {
            title: "must not commit".into(),
            body: None,
            stage_all: false,
            expected_revision: reviewed.index_revision,
        };
        assert!(commit(dir, &request).is_err());
        assert_eq!(reviewed.head_oid, inspect_status(dir).head_oid);
    }

    #[test]
    fn stage_unstage_draft_and_commit_flow() {
        let repo = tempfile::tempdir().unwrap();
        init_repo(repo.path());

        std::fs::create_dir_all(repo.path().join("src/features/sessions")).unwrap();
        std::fs::write(repo.path().join("src/features/sessions/demo.ts"), "export const x = 1;\n").unwrap();
        std::fs::write(repo.path().join("README.md"), "# demo\nline2\nupdated\n").unwrap();

        let st0 = inspect_status(repo.path());
        assert!(st0.available);
        assert_eq!(st0.branch.as_deref(), Some("main"));
        assert_eq!(st0.unstaged_files.len(), 1);
        assert_eq!(st0.untracked_files.len(), 1);

        // Per-file stage
        let st1 = stage_files(repo.path(), Some(&["README.md".into()]), None).unwrap();
        assert_eq!(st1.staged_files.len(), 1);
        assert_eq!(st1.staged_files[0].path, "README.md");

        // Local structural draft without API key
        let draft = draft_commit_message(repo.path()).unwrap();
        assert!(draft.title.starts_with("docs:"), "unexpected title: {}", draft.title);
        assert!(draft.body.contains("README.md"));
        assert!(draft.prompt_for_agent.contains("README.md"));

        // Per-file unstage
        let st2 = unstage_files(repo.path(), Some(&["README.md".into()])).unwrap();
        assert!(st2.staged_files.is_empty());

        // Full stage + commit
        let result = commit(
            repo.path(),
            &GitCommitRequest {
                title: "feat(sessions): add demo helper".into(),
                body: Some("Added demo.ts and updated README.".into()),
                stage_all: true,
                expected_revision: st2.worktree_revision,
            },
        )
        .unwrap();
        assert_eq!(result.short_oid.len(), 7);
        assert!(result.status.staged_files.is_empty());
        assert!(result.status.unstaged_files.is_empty());
        assert!(result.status.untracked_files.is_empty());
        assert_eq!(result.status.recent_commits[0].subject, "feat(sessions): add demo helper");
    }

    #[test]
    fn worktree_merge_conflict_aborts_cleanly_then_keeps_when_explicit() {
        let base = tempfile::tempdir().unwrap();
        let main_dir = base.path().join("main");
        let wt_dir = base.path().join("wt-feat");
        std::fs::create_dir(&main_dir).unwrap();
        init_repo(&main_dir);

        // Create linked worktree on branch feat/conflict
        git(&main_dir, &["worktree", "add", "-b", "feat/conflict", wt_dir.to_str().unwrap(), "main"]);

        // Divergent edits to README.md on main vs feat/conflict
        std::fs::write(main_dir.join("README.md"), "# main branch change\n").unwrap();
        git(&main_dir, &["add", "README.md"]);
        git(&main_dir, &["commit", "-m", "main edit"]);

        std::fs::write(wt_dir.join("README.md"), "# worktree branch change\n").unwrap();
        git(&wt_dir, &["add", "README.md"]);
        git(&wt_dir, &["commit", "-m", "wt edit"]);

        let wt_st = inspect_status(&wt_dir);
        assert!(wt_st.is_linked_worktree);
        assert_eq!(wt_st.branch.as_deref(), Some("feat/conflict"));
        assert_eq!(wt_st.default_base_branch.as_deref(), Some("main"));

        // 1) Default merge back to main: MUST abort cleanly and leave main clean!
        let aborted = merge_worktree(
            &wt_dir,
            &GitMergeWorktreeRequest {
                mode: GitMergeMode::Merge,
                target_branch: Some("main".into()),
                keep_conflicts: false,
                squash_message: None,
            },
        )
        .unwrap();
        assert_eq!(aborted.outcome, GitMergeOutcome::ConflictAborted);
        assert!(aborted.aborted);
        assert_eq!(aborted.conflicted_files, vec!["README.md".to_string()]);
        assert!(aborted.agent_handoff_prompt.is_some());

        // Verify main_dir is completely clean with no lingering MERGE_HEAD.
        let main_after = inspect_status(&main_dir);
        assert!(main_after.in_progress_op.is_none());
        assert!(main_after.conflicted_files.is_empty());
        assert!(main_after.staged_files.is_empty());
        assert!(main_after.unstaged_files.is_empty());

        // 2) Explicit secondary action: keep_conflicts = true keeps conflicts inside worktree for active Agent!
        let kept = merge_worktree(
            &wt_dir,
            &GitMergeWorktreeRequest {
                mode: GitMergeMode::Merge,
                target_branch: Some("main".into()),
                keep_conflicts: true,
                squash_message: None,
            },
        )
        .unwrap();
        assert_eq!(kept.outcome, GitMergeOutcome::ConflictKept);
        assert!(!kept.aborted);
        assert_eq!(kept.conflicted_files, vec!["README.md".to_string()]);
        assert!(kept.conflict_directory.is_some());

        // Main checkout is STILL clean, while wt_dir holds conflict markers for the Agent.
        let main_still_clean = inspect_status(&main_dir);
        assert!(main_still_clean.in_progress_op.is_none());
        let wt_conflict = inspect_status(&wt_dir);
        assert_eq!(wt_conflict.in_progress_op, Some(GitInProgressOp::Merge));
        assert_eq!(wt_conflict.conflicted_files, vec!["README.md".to_string()]);
    }

    #[test]
    fn worktree_squash_merge_and_push_to_bare_remote() {
        let base = tempfile::tempdir().unwrap();
        let origin_dir = base.path().join("origin.git");
        let main_dir = base.path().join("main");
        let wt_dir = base.path().join("wt-clean");
        std::fs::create_dir(&origin_dir).unwrap();
        std::fs::create_dir(&main_dir).unwrap();

        git(&origin_dir, &["init", "--bare", "-b", "main"]);
        init_repo(&main_dir);
        git(&main_dir, &["remote", "add", "origin", origin_dir.to_str().unwrap()]);
        git(&main_dir, &["push", "-u", "origin", "main"]);

        git(&main_dir, &["worktree", "add", "-b", "feat/squash", wt_dir.to_str().unwrap(), "main"]);
        std::fs::write(wt_dir.join("feature.txt"), "hello feature\n").unwrap();
        git(&wt_dir, &["add", "feature.txt"]);
        git(&wt_dir, &["commit", "-m", "feat: add feature"]);

        // Push feature branch safely to origin
        let pushed = push(
            &wt_dir,
            &GitPushRequest {
                remote: Some("origin".into()),
                set_upstream: true,
            },
        )
        .unwrap();
        assert_eq!(pushed.branch, "feat/squash");
        assert_eq!(pushed.upstream.as_deref(), Some("origin/feat/squash"));

        // Squash merge back into main
        let merged = merge_worktree(
            &wt_dir,
            &GitMergeWorktreeRequest {
                mode: GitMergeMode::Squash,
                target_branch: Some("main".into()),
                keep_conflicts: false,
                squash_message: Some("feat: squash deliver feature".into()),
            },
        )
        .unwrap();
        assert_eq!(merged.outcome, GitMergeOutcome::Merged);
        assert!(!merged.aborted);

        let main_st = inspect_status(&main_dir);
        assert_eq!(main_st.recent_commits[0].subject, "feat: squash deliver feature");
        assert!(main_dir.join("feature.txt").exists());
    }

    #[test]
    fn web_pr_url_handles_github_gitlab_and_sanitizes_credentials() {
        assert_eq!(
            sanitize_remote_url("https://user:secret-token@github.com/acme/cliora.git"),
            "https://github.com/acme/cliora.git"
        );
        assert_eq!(
            build_web_pr_url("git@github.com:acme/cliora.git", "feat/git-loop", Some("main")).as_deref(),
            Some("https://github.com/acme/cliora/compare/main...feat%2Fgit-loop?expand=1")
        );
        assert_eq!(
            build_web_pr_url("https://gitlab.example.com/group/cliora.git", "feat/x", Some("main")).as_deref(),
            Some("https://gitlab.example.com/group/cliora/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx&merge_request%5Btarget_branch%5D=main")
        );
    }

    #[test]
    fn stage_and_unstage_hunks_incrementally_with_conflict_guards_and_untracked_support() {
        let repo = tempfile::tempdir().unwrap();
        init_repo(repo.path());
        std::fs::write(repo.path().join("multi.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n").unwrap();
        git(repo.path(), &["add", "multi.txt"]);
        git(repo.path(), &["commit", "-m", "add multi"]);

        // Modify hunk 1 (line 1) and hunk 2 (line 9), plus add an untracked file.
        let edited = "ONE\n2\n3\n4\n5\n6\n7\n8\nNINE\n";
        std::fs::write(repo.path().join("multi.txt"), edited).unwrap();
        std::fs::write(repo.path().join("fresh.txt"), "alpha\nbeta\n").unwrap();

        let store = crate::acp::checkpoint::CheckpointStore::default();
        let review = store.review_local(repo.path(), "worktree", "multi.txt");
        assert!(review.available);

        // 1) Stage ONLY hunk 1 (line 1).
        let h1 = AcpHunkRange { old_start: 1, old_count: 1, new_start: 1, new_count: 1 };
        let h2 = AcpHunkRange { old_start: 9, old_count: 1, new_start: 9, new_count: 1 };
        let res1 = stage_hunk(repo.path(), "multi.txt", &review.base_ref, &review.current_hash, h1).unwrap();
        assert_eq!(res1.status, "applied", "{res1:?}");
        let staged_after_1 = run_git_cmd(repo.path(), &["show", ":multi.txt"], true).unwrap().stdout_text();
        assert_eq!(staged_after_1, "ONE\n2\n3\n4\n5\n6\n7\n8\n9\n");

        // 2) Stage hunk 2 incrementally onto the partially staged index.
        let res2 = stage_hunk(repo.path(), "multi.txt", &review.base_ref, &review.current_hash, h2).unwrap();
        assert_eq!(res2.status, "applied", "{res2:?}");
        let staged_after_2 = run_git_cmd(repo.path(), &["show", ":multi.txt"], true).unwrap().stdout_text();
        assert_eq!(staged_after_2, edited);

        // 3) Unstage ONLY hunk 1, leaving hunk 2 staged.
        let un1 = unstage_hunk(repo.path(), "multi.txt", &review.base_ref, &review.current_hash, h1).unwrap();
        assert_eq!(un1.status, "applied", "{un1:?}");
        let staged_after_un1 = run_git_cmd(repo.path(), &["show", ":multi.txt"], true).unwrap().stdout_text();
        assert_eq!(staged_after_un1, "1\n2\n3\n4\n5\n6\n7\n8\nNINE\n");

        // 4) Unstage hunk 2 (partially staged index -> reverse apply).
        let un2 = unstage_hunk(repo.path(), "multi.txt", &review.base_ref, &review.current_hash, h2).unwrap();
        assert_eq!(un2.status, "applied", "{un2:?}");
        let staged_after_un2 = run_git_cmd(repo.path(), &["show", ":multi.txt"], true).unwrap().stdout_text();
        assert_eq!(staged_after_un2, "1\n2\n3\n4\n5\n6\n7\n8\n9\n");

        // 5) External edit conflict guard refuses stale expected_hash without mutating index.
        std::fs::write(repo.path().join("multi.txt"), "EXTERNAL\n2\n3\n4\n5\n6\n7\n8\nNINE\n").unwrap();
        let conflict = stage_hunk(repo.path(), "multi.txt", &review.base_ref, &review.current_hash, h1).unwrap();
        assert_eq!(conflict.status, "conflict");
        assert_eq!(conflict.reason, Some("file_changed"));
        assert_eq!(run_git_cmd(repo.path(), &["show", ":multi.txt"], true).unwrap().stdout_text(), "1\n2\n3\n4\n5\n6\n7\n8\n9\n");

        // 6) Stage & unstage an untracked file hunk.
        let fresh_review = store.review_local(repo.path(), "worktree", "fresh.txt");
        assert!(fresh_review.available);
        let h_fresh = AcpHunkRange { old_start: 1, old_count: 0, new_start: 1, new_count: 2 };
        let st_fresh = stage_hunk(repo.path(), "fresh.txt", &fresh_review.base_ref, &fresh_review.current_hash, h_fresh).unwrap();
        assert_eq!(st_fresh.status, "applied", "{st_fresh:?}");
        assert_eq!(run_git_cmd(repo.path(), &["show", ":fresh.txt"], true).unwrap().stdout_text(), "alpha\nbeta\n");
        let un_fresh = unstage_hunk(repo.path(), "fresh.txt", &fresh_review.base_ref, &fresh_review.current_hash, h_fresh).unwrap();
        assert_eq!(un_fresh.status, "applied", "{un_fresh:?}");
        assert!(inspect_status(repo.path()).staged_files.is_empty());

        // 7) Path traversal and non-Git directory are refused.
        let traversal = stage_hunk(repo.path(), "../escape.txt", ABSENT, ABSENT, h1).unwrap();
        assert_eq!(traversal.status, "unavailable");
        assert_eq!(traversal.reason, Some("outside"));
        let plain = tempfile::tempdir().unwrap();
        let non_git = stage_hunk(plain.path(), "a.txt", ABSENT, ABSENT, h1).unwrap();
        assert_eq!(non_git.status, "unavailable");
        assert_eq!(non_git.reason, Some("not_git_repo"));

        // 8) Renamed file in worktree scope resolves HEAD:<old_path> consistently with review_local.
        git(repo.path(), &["mv", "multi.txt", "multi_renamed.txt"]);
        std::fs::write(repo.path().join("multi_renamed.txt"), edited).unwrap();
        let renamed_review = store.review_local(repo.path(), "worktree", "multi_renamed.txt");
        assert!(renamed_review.available, "{renamed_review:?}");
        let renamed_stage = stage_hunk(
            repo.path(),
            "multi_renamed.txt",
            &renamed_review.base_ref,
            &renamed_review.current_hash,
            h1,
        )
        .unwrap();
        assert_eq!(renamed_stage.status, "applied", "{renamed_stage:?}");
        assert_eq!(
            run_git_cmd(repo.path(), &["show", ":multi_renamed.txt"], true)
                .unwrap()
                .stdout_text(),
            "ONE\n2\n3\n4\n5\n6\n7\n8\n9\n"
        );
        let renamed_unstage = unstage_hunk(
            repo.path(),
            "multi_renamed.txt",
            &renamed_review.base_ref,
            &renamed_review.current_hash,
            h1,
        )
        .unwrap();
        assert_eq!(renamed_unstage.status, "applied", "{renamed_unstage:?}");
        assert_eq!(
            run_git_cmd(repo.path(), &["show", ":multi_renamed.txt"], true)
                .unwrap()
                .stdout_text(),
            "1\n2\n3\n4\n5\n6\n7\n8\n9\n"
        );
    }
}
