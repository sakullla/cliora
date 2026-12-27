//! Thin mobile RPC delegation adapter over the canonical `crate::git_delivery` module (R1/R2).
//!
//! All Git delivery operations (status, stage/unstage, commit, worktree merge/squash/rebase
//! with automatic conflict abort, safe push with zero force-push, and PR/MR creation) execute
//! through the single canonical `crate::git_delivery` implementation shared with desktop.

use std::path::Path;

use mobile_protocol::RemoteGitMergeMode;

pub use crate::git_delivery::{
    build_web_pr_url, GitCommitRequest, GitCommitResult, GitCommitSummary, GitCreatePrRequest,
    GitCreatePrResult, GitDeliveryStatus, GitInProgressOp, GitMergeMode, GitMergeOutcome,
    GitMergeWorktreeRequest, GitMergeWorktreeResult, GitPrCliKind, GitPushRequest, GitPushResult,
    GitStatusFile,
};

impl From<RemoteGitMergeMode> for GitMergeMode {
    fn from(mode: RemoteGitMergeMode) -> Self {
        match mode {
            RemoteGitMergeMode::Merge => Self::Merge,
            RemoteGitMergeMode::Squash => Self::Squash,
            RemoteGitMergeMode::Rebase => Self::Rebase,
        }
    }
}

pub fn inspect_status(cwd: &Path) -> GitDeliveryStatus {
    crate::git_delivery::inspect_status(cwd)
}

pub fn stage_files(
    cwd: &Path,
    paths: Option<&[String]>,
    unstage: bool,
    expected_revision: Option<&str>,
) -> Result<GitDeliveryStatus, String> {
    if unstage {
        crate::git_delivery::unstage_files(cwd, paths)
    } else {
        crate::git_delivery::stage_files(cwd, paths, expected_revision)
    }
}

pub fn commit(
    cwd: &Path,
    title: &str,
    body: Option<&str>,
    stage_all: bool,
    expected_revision: Option<&str>,
) -> Result<GitCommitResult, String> {
    crate::git_delivery::commit(
        cwd,
        &GitCommitRequest {
            title: title.to_owned(),
            body: body.map(str::to_owned),
            stage_all,
            expected_revision: expected_revision.map(str::to_owned),
        },
    )
}

pub fn push(
    cwd: &Path,
    remote: Option<&str>,
    set_upstream: bool,
) -> Result<GitPushResult, String> {
    crate::git_delivery::push(
        cwd,
        &GitPushRequest {
            remote: remote.map(str::to_owned),
            set_upstream,
        },
    )
}

pub fn merge_worktree(
    cwd: &Path,
    mode: GitMergeMode,
    target_branch: Option<&str>,
    keep_conflicts: bool,
    squash_message: Option<&str>,
) -> Result<GitMergeWorktreeResult, String> {
    crate::git_delivery::merge_worktree(
        cwd,
        &GitMergeWorktreeRequest {
            mode,
            target_branch: target_branch.map(str::to_owned),
            keep_conflicts,
            squash_message: squash_message.map(str::to_owned),
        },
    )
}

pub fn create_pr(
    cwd: &Path,
    title: &str,
    body: Option<&str>,
    base_branch: Option<&str>,
    draft: bool,
) -> Result<GitCreatePrResult, String> {
    crate::git_delivery::create_pr(
        cwd,
        &GitCreatePrRequest {
            title: title.to_owned(),
            body: body.map(str::to_owned),
            base_branch: base_branch.map(str::to_owned),
            draft,
        },
    )
}

