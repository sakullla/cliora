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

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use tempfile::tempdir;

    fn run_git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git invocation");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn init_repo(dir: &Path) {
        run_git(dir, &["init", "-b", "main"]);
        run_git(dir, &["config", "user.email", "test@cliora.dev"]);
        run_git(dir, &["config", "user.name", "Cliora Test"]);
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        run_git(dir, &["add", "README.md"]);
        run_git(dir, &["commit", "-m", "initial"]);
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

        let staged = stage_files(dir.path(), Some(&["a.txt".to_owned()]), false, None).unwrap();
        assert_eq!(staged.staged_files.len(), 1);
        let unstaged = stage_files(dir.path(), Some(&["a.txt".to_owned()]), true, None).unwrap();
        assert!(unstaged.staged_files.is_empty());

        let committed = commit(dir.path(), "feat: add a", Some("body"), true, unstaged.worktree_revision.as_deref()).unwrap();
        assert_eq!(committed.title, "feat: add a");
        assert!(committed.status.staged_files.is_empty());

        // Create a linked worktree with a conflicting edit and verify safe conflict abort.
        // A nested checkout is a separate repository, not a file to add
        // to the main index as part of the all-files commit below.
        let worktrees = tempdir().unwrap();
        let wt_dir = worktrees.path().join("wt-conflict");
        run_git(
            dir.path(),
            &["worktree", "add", "-b", "feat-conflict", wt_dir.to_str().unwrap()],
        );
        std::fs::write(wt_dir.join("README.md"), "branch-version\n").unwrap();
        commit(&wt_dir, "feat: branch edit", None, true, inspect_status(&wt_dir).worktree_revision.as_deref()).unwrap();

        std::fs::write(dir.path().join("README.md"), "main-version\n").unwrap();
        commit(dir.path(), "feat: main edit", None, true, inspect_status(dir.path()).worktree_revision.as_deref()).unwrap();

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
            build_web_pr_url("git@github.com:org/repo.git", "feat/x", Some("main")).as_deref(),
            Some("https://github.com/org/repo/compare/main...feat%2Fx?expand=1")
        );
        let cleaned = build_web_pr_url(
            "https://user:secret_token@gitlab.example.com/team/app.git",
            "fix-1",
            Some("main"),
        )
        .unwrap();
        assert!(!cleaned.contains("secret_token"));
        assert!(cleaned.starts_with("https://gitlab.example.com/team/app/-/merge_requests/new"));
    }
}
