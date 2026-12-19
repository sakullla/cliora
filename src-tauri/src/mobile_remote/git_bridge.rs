//! Local Git delivery backend bridge for Mobile Remote Control (R2).
//!
//! Matches `@m1-delivery`'s `crate::git_delivery` public JSON contract byte-for-byte
//! (`#[serde(rename_all = "camelCase")]`) so mobile RPCs work end-to-end in this isolated
//! workspace and can delegate 1:1 to `crate::git_delivery` after M1/M2 integration.
//!
//! Safety invariants (R2, R18):
//! - NEVER executes `git push --force`, `--force-with-lease`, or destructive history resets.
//! - Worktree merge / squash / rebase automatically aborts on conflict unless `keep_conflicts`
//!   is explicitly `true`, keeping the target branch clean and reporting conflicted files.
//! - Rejects non-Git directories, bare repos, and dirty/in-progress states with clear reasons.

use std::path::{Path, PathBuf};
use std::process::Command;

use mobile_protocol::RemoteGitMergeMode;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitInProgressOp {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitPrCliKind {
    Gh,
    Glab,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitMergeMode {
    Merge,
    Squash,
    Rebase,
}

impl From<RemoteGitMergeMode> for GitMergeMode {
    fn from(mode: RemoteGitMergeMode) -> Self {
        match mode {
            RemoteGitMergeMode::Merge => Self::Merge,
            RemoteGitMergeMode::Squash => Self::Squash,
            RemoteGitMergeMode::Rebase => Self::Rebase,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitMergeOutcome {
    Merged,
    Rebased,
    ConflictAborted,
    ConflictKept,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusFile {
    pub path: String,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author: String,
    pub relative_time: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDeliveryStatus {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub detached_head: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_progress_op: Option<GitInProgressOp>,
    pub is_linked_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_checkout: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base_branch: Option<String>,
    pub staged_files: Vec<GitStatusFile>,
    pub unstaged_files: Vec<GitStatusFile>,
    pub untracked_files: Vec<GitStatusFile>,
    pub conflicted_files: Vec<String>,
    pub recent_commits: Vec<GitCommitSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_cli: Option<GitPrCliKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_pr_url: Option<String>,
}

impl GitDeliveryStatus {
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            available: false,
            reason: Some(reason.into()),
            repo_root: None,
            branch: None,
            detached_head: false,
            head_oid: None,
            upstream: None,
            remote_name: None,
            remote_url: None,
            ahead: 0,
            behind: 0,
            in_progress_op: None,
            is_linked_worktree: false,
            main_checkout: None,
            default_base_branch: None,
            staged_files: Vec::new(),
            unstaged_files: Vec::new(),
            untracked_files: Vec::new(),
            conflicted_files: Vec::new(),
            recent_commits: Vec::new(),
            pr_cli: None,
            web_pr_url: None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub oid: String,
    pub short_oid: String,
    pub title: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    pub remote: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_pr_url: Option<String>,
    pub output: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMergeWorktreeResult {
    pub outcome: GitMergeOutcome,
    pub mode: GitMergeMode,
    pub source_branch: String,
    pub target_branch: String,
    pub conflicted_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_directory: Option<String>,
    pub aborted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_handoff_prompt: Option<String>,
    pub message: String,
    pub status: GitDeliveryStatus,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCreatePrResult {
    pub created: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_used: Option<GitPrCliKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_web_url: Option<String>,
    pub branch: String,
    pub message: String,
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args);
    let output = cmd
        .output()
        .map_err(|err| format!("无法执行 git 命令：{err}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim_end().to_owned())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        Err(if detail.is_empty() {
            format!("git {} 执行失败", args.first().copied().unwrap_or_default())
        } else {
            detail
        })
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

fn detect_pr_cli() -> Option<GitPrCliKind> {
    if Command::new("gh").arg("--version").output().is_ok_and(|o| o.status.success()) {
        return Some(GitPrCliKind::Gh);
    }
    if Command::new("glab").arg("--version").output().is_ok_and(|o| o.status.success()) {
        return Some(GitPrCliKind::Glab);
    }
    None
}

/// Derive a safe web PR/MR creation URL from a GitHub/GitLab/Gitea/Bitbucket remote URL.
pub fn derive_web_pr_url(remote_url: &str, branch: &str, base: Option<&str>) -> Option<String> {
    let trimmed = remote_url.trim().trim_end_matches(".git");
    if trimmed.is_empty() || branch.trim().is_empty() {
        return None;
    }
    let https_base = if let Some(rest) = trimmed.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        format!("https://{host}/{}", path.trim_start_matches('/'))
    } else if let Some(rest) = trimmed.strip_prefix("ssh://git@") {
        let (host, path) = rest.split_once('/')?;
        let host_clean = host.split(':').next().unwrap_or(host);
        format!("https://{host_clean}/{path}")
    } else if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        // Strip any embedded userinfo credentials before deriving public PR URL!
        let mut parsed = url::Url::parse(trimmed).ok()?;
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.to_string().trim_end_matches('/').to_owned()
    } else {
        return None;
    };

    let lower = https_base.to_ascii_lowercase();
    let enc_branch = percent_encoding::utf8_percent_encode(branch, percent_encoding::NON_ALPHANUMERIC);
    if lower.contains("gitlab") {
        let mut url = format!(
            "{https_base}/-/merge_requests/new?merge_request%5Bsource_branch%5D={enc_branch}"
        );
        if let Some(b) = base.filter(|s| !s.trim().is_empty()) {
            let enc_base = percent_encoding::utf8_percent_encode(b, percent_encoding::NON_ALPHANUMERIC);
            url.push_str(&format!("&merge_request%5Btarget_branch%5D={enc_base}"));
        }
        Some(url)
    } else if lower.contains("bitbucket") {
        Some(format!("{https_base}/pull-requests/new?source={enc_branch}"))
    } else {
        // GitHub / Gitea / Forgejo standard compare URL
        match base.filter(|s| !s.trim().is_empty()) {
            Some(b) => {
                let enc_base =
                    percent_encoding::utf8_percent_encode(b, percent_encoding::NON_ALPHANUMERIC);
                Some(format!("{https_base}/compare/{enc_base}...{enc_branch}?expand=1"))
            }
            None => Some(format!("{https_base}/pull/new/{enc_branch}")),
        }
    }
}

fn sanitize_remote_url(raw: &str) -> String {
    if let Ok(mut parsed) = url::Url::parse(raw.trim()) {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        return parsed.to_string();
    }
    raw.trim().to_owned()
}

pub fn inspect_status(cwd: &Path) -> GitDeliveryStatus {
    if !cwd.is_dir() {
        return GitDeliveryStatus::unavailable("会话工作目录不存在");
    }
    let Ok(is_bare) = run_git(cwd, &["rev-parse", "--is-bare-repository"]) else {
        return GitDeliveryStatus::unavailable("当前目录不是 Git 仓库");
    };
    if is_bare == "true" {
        return GitDeliveryStatus::unavailable("不支持在裸仓库中执行交付操作");
    }
    let Ok(repo_root) = run_git(cwd, &["rev-parse", "--show-toplevel"]) else {
        return GitDeliveryStatus::unavailable("当前目录不是 Git 工作树");
    };

    let git_dir = run_git(cwd, &["rev-parse", "--git-dir"])
        .ok()
        .map(|raw| {
            let p = PathBuf::from(&raw);
            if p.is_absolute() { p } else { cwd.join(p) }
        });
    let git_common_dir = run_git(cwd, &["rev-parse", "--git-common-dir"])
        .ok()
        .map(|raw| {
            let p = PathBuf::from(&raw);
            if p.is_absolute() { p } else { cwd.join(p) }
        });

    let is_linked_worktree = match (&git_dir, &git_common_dir) {
        (Some(d), Some(c)) => {
            std::fs::canonicalize(d).ok() != std::fs::canonicalize(c).ok()
        }
        _ => false,
    };
    let main_checkout = if is_linked_worktree {
        git_common_dir
            .as_deref()
            .and_then(|c| c.parent())
            .map(|p| p.to_string_lossy().into_owned())
    } else {
        None
    };

    let in_progress_op = git_dir.as_deref().and_then(detect_in_progress_op);
    let head_oid = run_git(cwd, &["rev-parse", "HEAD"]).ok().filter(|s| !s.is_empty());
    let branch_raw = run_git(cwd, &["symbolic-ref", "--short", "HEAD"]).ok();
    let detached_head = branch_raw.is_none() && head_oid.is_some();
    let branch = branch_raw.filter(|s| !s.is_empty());

    let upstream = run_git(cwd, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .ok()
        .filter(|s| !s.is_empty());

    let (ahead, behind) = if upstream.is_some() {
        run_git(cwd, &["rev-list", "--left-right", "--count", "HEAD...@{u}"])
            .ok()
            .and_then(|line| {
                let mut parts = line.split_whitespace();
                let a = parts.next()?.parse::<u32>().ok()?;
                let b = parts.next()?.parse::<u32>().ok()?;
                Some((a, b))
            })
            .unwrap_or((0, 0))
    } else {
        (0, 0)
    };

    let remote_name = upstream
        .as_deref()
        .and_then(|u| u.split('/').next())
        .map(str::to_owned)
        .or_else(|| {
            run_git(cwd, &["remote"])
                .ok()
                .and_then(|out| out.lines().next().map(|l| l.trim().to_owned()))
                .filter(|s| !s.is_empty())
        });
    let remote_url = remote_name
        .as_deref()
        .and_then(|name| run_git(cwd, &["remote", "get-url", name]).ok())
        .map(|url| sanitize_remote_url(&url));

    let default_base_branch = run_git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .ok()
        .and_then(|s| s.strip_prefix("origin/").map(str::to_owned))
        .or_else(|| {
            for candidate in ["main", "master"] {
                if run_git(cwd, &["rev-parse", "--verify", &format!("refs/heads/{candidate}")]).is_ok() {
                    return Some(candidate.to_owned());
                }
            }
            None
        });

    let mut staged_files = Vec::new();
    let mut unstaged_files = Vec::new();
    let mut untracked_files = Vec::new();
    let mut conflicted_files = Vec::new();

    if let Ok(porcelain) = run_git(cwd, &["status", "--porcelain=v1", "-uall"]) {
        for line in porcelain.lines() {
            if line.len() < 3 {
                continue;
            }
            let bytes = line.as_bytes();
            let x = bytes[0] as char;
            let y = bytes[1] as char;
            let rest = line[3..].trim();
            let (path, orig_path) = if let Some((orig, newp)) = rest.split_once(" -> ") {
                (newp.to_owned(), Some(orig.to_owned()))
            } else {
                (rest.to_owned(), None)
            };

            if matches!((x, y), ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D')) {
                conflicted_files.push(path.clone());
                continue;
            }
            if x == '?' && y == '?' {
                untracked_files.push(GitStatusFile {
                    path,
                    code: "??".to_owned(),
                    orig_path: None,
                });
                continue;
            }
            if x != ' ' {
                staged_files.push(GitStatusFile {
                    path: path.clone(),
                    code: x.to_string(),
                    orig_path: orig_path.clone(),
                });
            }
            if y != ' ' {
                unstaged_files.push(GitStatusFile {
                    path,
                    code: y.to_string(),
                    orig_path: None,
                });
            }
        }
    }

    let mut recent_commits = Vec::new();
    if let Ok(log_out) = run_git(
        cwd,
        &[
            "log",
            "-n",
            "8",
            "--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%cr",
        ],
    ) {
        for line in log_out.lines() {
            let parts: Vec<&str> = line.split('\x1f').collect();
            if parts.len() == 5 {
                recent_commits.push(GitCommitSummary {
                    oid: parts[0].to_owned(),
                    short_oid: parts[1].to_owned(),
                    subject: parts[2].to_owned(),
                    author: parts[3].to_owned(),
                    relative_time: parts[4].to_owned(),
                });
            }
        }
    }

    let pr_cli = detect_pr_cli();
    let web_pr_url = match (remote_url.as_deref(), branch.as_deref()) {
        (Some(url), Some(br)) => derive_web_pr_url(url, br, default_base_branch.as_deref()),
        _ => None,
    };

    GitDeliveryStatus {
        available: true,
        reason: None,
        repo_root: Some(repo_root),
        branch,
        detached_head,
        head_oid,
        upstream,
        remote_name,
        remote_url,
        ahead,
        behind,
        in_progress_op,
        is_linked_worktree,
        main_checkout,
        default_base_branch,
        staged_files,
        unstaged_files,
        untracked_files,
        conflicted_files,
        recent_commits,
        pr_cli,
        web_pr_url,
    }
}

fn validate_git_paths(paths: &[String]) -> Result<(), String> {
    for p in paths {
        let trimmed = p.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains('\0') {
            return Err("包含无效的 Git 文件路径参数".to_owned());
        }
    }
    Ok(())
}

pub fn stage_files(
    cwd: &Path,
    paths: Option<&[String]>,
    unstage: bool,
) -> Result<GitDeliveryStatus, String> {
    let status = inspect_status(cwd);
    if !status.available {
        return Err(status.reason.unwrap_or_else(|| "当前目录不是 Git 仓库".to_owned()));
    }
    if unstage {
        match paths {
            Some(list) if !list.is_empty() => {
                validate_git_paths(list)?;
                let mut args: Vec<&str> = vec!["reset", "HEAD", "--"];
                args.extend(list.iter().map(String::as_str));
                // Unborn HEAD fallback: `git rm --cached`
                if run_git(cwd, &args).is_err() {
                    let mut rm_args: Vec<&str> = vec!["rm", "--cached", "--"];
                    rm_args.extend(list.iter().map(String::as_str));
                    run_git(cwd, &rm_args)?;
                }
            }
            _ => {
                if run_git(cwd, &["reset", "HEAD"]).is_err() {
                    run_git(cwd, &["rm", "-r", "--cached", "."])?;
                }
            }
        }
    } else {
        match paths {
            Some(list) if !list.is_empty() => {
                validate_git_paths(list)?;
                let mut args: Vec<&str> = vec!["add", "--"];
                args.extend(list.iter().map(String::as_str));
                run_git(cwd, &args)?;
            }
            _ => {
                run_git(cwd, &["add", "-A"])?;
            }
        }
    }
    Ok(inspect_status(cwd))
}

pub fn commit(
    cwd: &Path,
    title: &str,
    body: Option<&str>,
    stage_all: bool,
) -> Result<GitCommitResult, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("提交标题不能为空".to_owned());
    }
    let status = inspect_status(cwd);
    if !status.available {
        return Err(status.reason.unwrap_or_else(|| "当前目录不是 Git 仓库".to_owned()));
    }
    if status.in_progress_op.is_some() {
        return Err("仓库存在未完成的 merge/rebase/cherry-pick 状态，请先处理".to_owned());
    }
    if stage_all {
        run_git(cwd, &["add", "-A"])?;
    }
    let message = match body.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => format!("{title}\n\n{b}"),
        None => title.to_owned(),
    };
    run_git(cwd, &["commit", "-m", &message])?;
    let oid = run_git(cwd, &["rev-parse", "HEAD"])?;
    let short_oid = run_git(cwd, &["rev-parse", "--short", "HEAD"])?;
    let refreshed = inspect_status(cwd);
    Ok(GitCommitResult {
        oid,
        short_oid,
        title: title.to_owned(),
        status: refreshed,
    })
}

/// Safe non-force push ONLY (R2/R18 red line: NEVER passes `--force` or `--force-with-lease`).
pub fn push(
    cwd: &Path,
    remote: Option<&str>,
    set_upstream: bool,
) -> Result<GitPushResult, String> {
    let status = inspect_status(cwd);
    if !status.available {
        return Err(status.reason.unwrap_or_else(|| "当前目录不是 Git 仓库".to_owned()));
    }
    let branch = status
        .branch
        .clone()
        .ok_or_else(|| "当前处于分离 HEAD 状态，请先切换到具名分支".to_owned())?;
    let remote_name = remote
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(status.remote_name.clone())
        .ok_or_else(|| "未配置 Git 远端（origin）".to_owned())?;
    if remote_name.starts_with('-') || branch.starts_with('-') {
        return Err("无效的远端或分支名".to_owned());
    }

    let args: Vec<&str> = if set_upstream || status.upstream.is_none() {
        vec!["push", "--set-upstream", &remote_name, &branch]
    } else {
        vec!["push", &remote_name, &branch]
    };
    let output = run_git(cwd, &args)?;
    let refreshed = inspect_status(cwd);
    Ok(GitPushResult {
        remote: remote_name,
        branch,
        upstream: refreshed.upstream.clone(),
        remote_url: refreshed.remote_url.clone(),
        web_pr_url: refreshed.web_pr_url.clone(),
        output,
        status: refreshed,
    })
}

pub fn merge_worktree(
    cwd: &Path,
    mode: GitMergeMode,
    target_branch: Option<&str>,
    keep_conflicts: bool,
    squash_message: Option<&str>,
) -> Result<GitMergeWorktreeResult, String> {
    let status = inspect_status(cwd);
    if !status.available {
        return Err(status.reason.unwrap_or_else(|| "当前目录不是 Git 仓库".to_owned()));
    }
    if status.in_progress_op.is_some() {
        return Err("当前工作树存在未完成的 Git 操作，无法合并".to_owned());
    }
    let source_branch = status
        .branch
        .clone()
        .ok_or_else(|| "当前处于分离 HEAD 状态，无法合并".to_owned())?;
    let target = target_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(status.default_base_branch.clone())
        .ok_or_else(|| "无法确定目标基线分支".to_owned())?;
    if source_branch == target {
        return Err("源分支与目标分支相同，无需合并".to_owned());
    }
    if target.starts_with('-') {
        return Err("无效的目标分支名".to_owned());
    }

    if mode == GitMergeMode::Rebase {
        match run_git(cwd, &["rebase", &target]) {
            Ok(_) => {
                let refreshed = inspect_status(cwd);
                return Ok(GitMergeWorktreeResult {
                    outcome: GitMergeOutcome::Rebased,
                    mode,
                    source_branch,
                    target_branch: target,
                    conflicted_files: Vec::new(),
                    conflict_directory: None,
                    aborted: false,
                    agent_handoff_prompt: None,
                    message: "变基完成".to_owned(),
                    status: refreshed,
                });
            }
            Err(_) => {
                let conflicts = list_conflicted_files(cwd);
                if !keep_conflicts {
                    let _ = run_git(cwd, &["rebase", "--abort"]);
                }
                let refreshed = inspect_status(cwd);
                let handoff = format!(
                    "Please resolve the rebase conflicts when rebasing `{source_branch}` onto `{target}`. Conflicted files: {}",
                    conflicts.join(", ")
                );
                return Ok(GitMergeWorktreeResult {
                    outcome: if keep_conflicts {
                        GitMergeOutcome::ConflictKept
                    } else {
                        GitMergeOutcome::ConflictAborted
                    },
                    mode,
                    source_branch,
                    target_branch: target,
                    conflicted_files: conflicts,
                    conflict_directory: keep_conflicts
                        .then(|| cwd.to_string_lossy().into_owned()),
                    aborted: !keep_conflicts,
                    agent_handoff_prompt: Some(handoff),
                    message: if keep_conflicts {
                        "变基遇到冲突，已保留冲突现场待处理".to_owned()
                    } else {
                        "变基遇到冲突，已自动安全中止以保持工作树干净".to_owned()
                    },
                    status: refreshed,
                });
            }
        }
    }

    // Merge / Squash runs in the main checkout when operating from a linked worktree.
    let target_dir = status
        .main_checkout
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd.to_path_buf());
    let target_status = inspect_status(&target_dir);
    if target_status.in_progress_op.is_some()
        || !target_status.staged_files.is_empty()
        || !target_status.unstaged_files.is_empty()
    {
        return Err("目标主仓库存在未提交修改或未完成操作，已拒绝合并以保护工作区".to_owned());
    }
    if target_status.branch.as_deref() != Some(target.as_str()) {
        run_git(&target_dir, &["checkout", &target])?;
    }

    let merge_res = match mode {
        GitMergeMode::Merge => run_git(&target_dir, &["merge", "--no-edit", &source_branch]),
        GitMergeMode::Squash => {
            let sq = run_git(&target_dir, &["merge", "--squash", &source_branch]);
            if sq.is_ok() {
                let msg = squash_message
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("chore: squash merge {source_branch} into {target}"));
                run_git(&target_dir, &["commit", "-m", &msg])
            } else {
                sq
            }
        }
        GitMergeMode::Rebase => unreachable!(),
    };

    match merge_res {
        Ok(_) => {
            let refreshed = inspect_status(cwd);
            Ok(GitMergeWorktreeResult {
                outcome: GitMergeOutcome::Merged,
                mode,
                source_branch,
                target_branch: target,
                conflicted_files: Vec::new(),
                conflict_directory: None,
                aborted: false,
                agent_handoff_prompt: None,
                message: "合并完成".to_owned(),
                status: refreshed,
            })
        }
        Err(_) => {
            let conflicts = list_conflicted_files(&target_dir);
            if !keep_conflicts {
                if mode == GitMergeMode::Squash {
                    let _ = run_git(&target_dir, &["reset", "--merge"]);
                } else {
                    let _ = run_git(&target_dir, &["merge", "--abort"]);
                }
            }
            let refreshed = inspect_status(cwd);
            let handoff = format!(
                "Please resolve the merge conflicts when merging `{source_branch}` into `{target}`. Conflicted files: {}",
                conflicts.join(", ")
            );
            Ok(GitMergeWorktreeResult {
                outcome: if keep_conflicts {
                    GitMergeOutcome::ConflictKept
                } else {
                    GitMergeOutcome::ConflictAborted
                },
                mode,
                source_branch,
                target_branch: target,
                conflicted_files: conflicts,
                conflict_directory: keep_conflicts
                    .then(|| target_dir.to_string_lossy().into_owned()),
                aborted: !keep_conflicts,
                agent_handoff_prompt: Some(handoff),
                message: if keep_conflicts {
                    "合并遇到冲突，已保留冲突现场待处理".to_owned()
                } else {
                    "合并遇到冲突，已自动安全中止以保持目标分支干净".to_owned()
                },
                status: refreshed,
            })
        }
    }
}

fn list_conflicted_files(dir: &Path) -> Vec<String> {
    run_git(dir, &["diff", "--name-only", "--diff-filter=U"])
        .ok()
        .map(|out| {
            out.lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub fn create_pr(
    cwd: &Path,
    title: &str,
    body: Option<&str>,
    base_branch: Option<&str>,
    draft: bool,
) -> Result<GitCreatePrResult, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("PR 标题不能为空".to_owned());
    }
    let status = inspect_status(cwd);
    if !status.available {
        return Err(status.reason.unwrap_or_else(|| "当前目录不是 Git 仓库".to_owned()));
    }
    let branch = status
        .branch
        .clone()
        .ok_or_else(|| "当前处于分离 HEAD 状态，无法创建 PR".to_owned())?;
    let base = base_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(status.default_base_branch.clone());
    let fallback_web_url = status
        .remote_url
        .as_deref()
        .and_then(|url| derive_web_pr_url(url, &branch, base.as_deref()));

    match status.pr_cli {
        Some(GitPrCliKind::Gh) => {
            let mut cmd = Command::new("gh");
            cmd.current_dir(cwd)
                .args(["pr", "create", "--title", title, "--body", body.unwrap_or("")]);
            if let Some(ref b) = base {
                cmd.args(["--base", b]);
            }
            if draft {
                cmd.arg("--draft");
            }
            let out = cmd.output().map_err(|err| format!("调用 gh 失败：{err}"))?;
            if out.status.success() {
                let pr_url = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .rev()
                    .find(|l| l.starts_with("http"))
                    .map(|l| l.trim().to_owned());
                Ok(GitCreatePrResult {
                    created: true,
                    cli_used: Some(GitPrCliKind::Gh),
                    pr_url,
                    fallback_web_url,
                    branch,
                    message: "PR 创建成功".to_owned(),
                })
            } else {
                let err_text = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                Ok(GitCreatePrResult {
                    created: false,
                    cli_used: Some(GitPrCliKind::Gh),
                    pr_url: None,
                    fallback_web_url,
                    branch,
                    message: if err_text.is_empty() {
                        "gh 创建 PR 失败，可使用网页链接继续".to_owned()
                    } else {
                        err_text
                    },
                })
            }
        }
        Some(GitPrCliKind::Glab) => {
            let mut cmd = Command::new("glab");
            cmd.current_dir(cwd).args([
                "mr",
                "create",
                "--title",
                title,
                "--description",
                body.unwrap_or(""),
                "--yes",
            ]);
            if let Some(ref b) = base {
                cmd.args(["--target-branch", b]);
            }
            if draft {
                cmd.arg("--draft");
            }
            let out = cmd.output().map_err(|err| format!("调用 glab 失败：{err}"))?;
            if out.status.success() {
                let pr_url = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .rev()
                    .find(|l| l.starts_with("http"))
                    .map(|l| l.trim().to_owned());
                Ok(GitCreatePrResult {
                    created: true,
                    cli_used: Some(GitPrCliKind::Glab),
                    pr_url,
                    fallback_web_url,
                    branch,
                    message: "MR 创建成功".to_owned(),
                })
            } else {
                let err_text = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                Ok(GitCreatePrResult {
                    created: false,
                    cli_used: Some(GitPrCliKind::Glab),
                    pr_url: None,
                    fallback_web_url,
                    branch,
                    message: if err_text.is_empty() {
                        "glab 创建 MR 失败，可使用网页链接继续".to_owned()
                    } else {
                        err_text
                    },
                })
            }
        }
        None => Ok(GitCreatePrResult {
            created: false,
            cli_used: None,
            pr_url: None,
            fallback_web_url,
            branch,
            message: "未检测到 gh / glab CLI，已返回远端网页创建链接".to_owned(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn init_repo(dir: &Path) {
        run_git(dir, &["init", "-b", "main"]).unwrap();
        run_git(dir, &["config", "user.email", "test@cliora.dev"]).unwrap();
        run_git(dir, &["config", "user.name", "Cliora Test"]).unwrap();
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        run_git(dir, &["add", "README.md"]).unwrap();
        run_git(dir, &["commit", "-m", "initial"]).unwrap();
    }

    #[test]
    fn status_stage_unstage_commit_and_conflict_abort_work() {
        let dir = tempdir().unwrap();
        init_repo(dir.path());

        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        let st = inspect_status(dir.path());
        assert!(st.available);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.untracked_files.len(), 1);

        let staged = stage_files(dir.path(), Some(&["a.txt".to_owned()]), false).unwrap();
        assert_eq!(staged.staged_files.len(), 1);
        let unstaged = stage_files(dir.path(), Some(&["a.txt".to_owned()]), true).unwrap();
        assert!(unstaged.staged_files.is_empty());

        let committed = commit(dir.path(), "feat: add a", Some("body"), true).unwrap();
        assert_eq!(committed.title, "feat: add a");
        assert!(committed.status.staged_files.is_empty());

        // Create a linked worktree with a conflicting edit and verify safe conflict abort.
        let wt_dir = dir.path().join("wt-conflict");
        run_git(
            dir.path(),
            &["worktree", "add", "-b", "feat-conflict", wt_dir.to_str().unwrap()],
        )
        .unwrap();
        std::fs::write(wt_dir.join("README.md"), "branch-version\n").unwrap();
        commit(&wt_dir, "feat: branch edit", None, true).unwrap();

        std::fs::write(dir.path().join("README.md"), "main-version\n").unwrap();
        commit(dir.path(), "feat: main edit", None, true).unwrap();

        let res = merge_worktree(&wt_dir, GitMergeMode::Merge, Some("main"), false, None).unwrap();
        assert_eq!(res.outcome, GitMergeOutcome::ConflictAborted);
        assert!(res.aborted);
        assert!(res.conflicted_files.iter().any(|f| f == "README.md"));
        // Main checkout must remain clean after automatic conflict abort.
        let main_st = inspect_status(dir.path());
        assert!(main_st.in_progress_op.is_none());
        assert!(main_st.conflicted_files.is_empty());
    }

    #[test]
    fn derives_web_pr_urls_and_strips_embedded_credentials() {
        assert_eq!(
            derive_web_pr_url("git@github.com:org/repo.git", "feat/x", Some("main")).as_deref(),
            Some("https://github.com/org/repo/compare/main...feat%2Fx?expand=1")
        );
        let cleaned = derive_web_pr_url(
            "https://user:secret_token@gitlab.example.com/team/app.git",
            "fix-1",
            Some("main"),
        )
        .unwrap();
        assert!(!cleaned.contains("secret_token"));
        assert!(cleaned.starts_with("https://gitlab.example.com/team/app/-/merge_requests/new"));
    }
}
