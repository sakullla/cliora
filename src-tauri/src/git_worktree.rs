//! Create a linked Git worktree for one new local session.
//!
//! `git_context` stays read-only. This module is the only place that runs `git`
//! to add a worktree, and it records the result in the local ledger.

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader, ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, OptionalExtension};

use crate::database::Database;
use crate::git_status::find_git;
use crate::safe_fs::{self, Expect, ReadRefusal, Resolved};

const LEDGER_TABLE: &str = "worktree_ledger";
const PREPARE_TABLE: &str = "worktree_prepare";
const DEFAULT_BASE_TABLE: &str = "worktree_default_base";
const COPY_FILES_TABLE: &str = "worktree_copy_files";
const ENVIRONMENT_UNPREPARED: &str = "unprepared";
const ENVIRONMENT_PREPARED: &str = "prepared";
const MAX_COPY_PATHS: usize = 64;
const MAX_COPY_PATH_CHARS: usize = 512;
const MAX_COPY_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PREPARE_LOG_LINES: usize = 200;
const MAX_PREPARE_LINE_CHARS: usize = 512;
const MAX_PREPARE_TAIL_CHARS: usize = 500;
const MAX_RAW_LINE_BYTES: usize = 16 * 1024;

/// Serializes name allocation so two new sessions cannot take the same branch.
static CREATE_LOCK: Mutex<()> = Mutex::new(());

/// Stage names for one explicit worktree launch. The command layer turns them
/// into progress events; the launch result stays authoritative.
pub(crate) const STAGE_CREATING: &str = "creating";
pub(crate) const STAGE_PREPARING: &str = "preparing";
pub(crate) const STAGE_STARTING: &str = "starting";
pub(crate) const STAGE_SUCCEEDED: &str = "succeeded";
pub(crate) const STAGE_FAILED: &str = "failed";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PreparedWorktree {
    pub directory: PathBuf,
    pub branch: String,
    pub main_checkout: PathBuf,
}

/// Which commit a new worktree starts from. `Default` follows the repository's own
/// trunk; `Head` is used only when the user asks for the current commit.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WorktreeBase {
    #[default]
    Default,
    Head,
    Reference { reference: String },
}

/// What a creation will really start from, resolved before anything is written.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBasePreview {
    /// `default`, `head` or `reference`.
    pub kind: String,
    /// The ref that will be used, e.g. `origin/main`.
    pub reference: Option<String>,
    pub commit: Option<String>,
    pub short_commit: Option<String>,
    /// Remote name when the base is a remote-tracking branch.
    pub remote: Option<String>,
    /// Branch name without the remote prefix.
    pub branch: Option<String>,
    /// The branch `prepare_with` would create for this task text, computed by the
    /// same `branch_base`/`unique_branch` pair so the preview cannot drift from
    /// the creation. Absent when the existing branches could not be read.
    pub proposed_branch: Option<String>,
    /// Visible reason when the default could not be used unchanged.
    pub degraded: Option<String>,
    /// The repository's saved default base, when `Default` follows it instead of
    /// the remote trunk.
    pub configured_default: Option<String>,
    /// Candidates the user has to choose from when no default is identifiable.
    pub candidates: Vec<String>,
    /// Existing local branches, sorted. A new worktree branch cannot take one of these
    /// names, so the launcher shows them as taken instead of letting a creation fail.
    /// Empty when the branches could not be read, which is unknown, not "none exist".
    pub branches: Vec<String>,
    pub available: bool,
    pub reason: Option<String>,
}

/// A base that resolved to a real commit, or the reason it did not.
#[derive(Clone, Debug, PartialEq, Eq)]
enum BaseResolution {
    Resolved { reference: String, commit: String, remote: Option<String>, branch: Option<String>, degraded: Option<String> },
    Unavailable { reason: String, candidates: Vec<String> },
}

/// One outcome entry for a configured ignored-file copy rule.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCopyOutcome {
    pub path: String,
    /// `copied`, `skipped_missing`, `skipped_tracked`, `skipped_unsafe`, or `failed`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Summary of declarative ignored-file copies performed before running the prepare command.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCopySummary {
    pub copied: Vec<String>,
    pub skipped: Vec<WorktreeCopyOutcome>,
}

/// Stored repository-scoped ignored-file copy list.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCopyFiles {
    pub main_checkout: String,
    pub paths: Vec<String>,
}

/// Read-only preflight inspection before closing or cleaning up a worktree session.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCleanupInspection {
    /// True only for a Cliora-managed linked worktree recorded in `worktree_ledger`
    /// that is not the repository's main checkout.
    pub managed: bool,
    pub worktree_path: String,
    pub main_checkout: Option<String>,
    pub branch: Option<String>,
    pub missing: bool,
    pub other_running_sessions: Vec<String>,
    pub dirty_files: Vec<String>,
    pub unmerged_commits: Vec<String>,
    pub clean_and_merged: bool,
    pub detail: Option<String>,
}

/// One progress event of an explicit worktree launch. Every field is known at
/// the moment the stage is reached; a later stage never rewrites an earlier one.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeLaunchEvent {
    pub operation_id: String,
    /// `creating`, `preparing`, `starting`, `succeeded` or `failed`.
    pub stage: &'static str,
    /// The worktree directory, once it exists.
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    /// The workbench session, once it started.
    pub session_id: Option<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_summary: Option<WorktreeCopySummary>,
}

/// Progress for one explicit creation. Never used for a plain or remote launch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorktreeProgress {
    /// The directory exists and its ledger row is written; the environment
    /// command is about to run.
    Preparing { directory: PathBuf, branch: String },
    /// Declarative ignored files copied into the new worktree before the prepare command.
    CopySummary { directory: PathBuf, branch: String, summary: WorktreeCopySummary },
    /// One bounded stdout/stderr line streamed from the prepare command.
    PrepareLog { directory: PathBuf, branch: String, line: String },
    /// The environment command failed. The worktree and its ledger row stay.
    PrepareFailed { directory: PathBuf, branch: String, error: String },
}

/// Options only an explicit creation carries.
#[derive(Clone, Debug)]
pub(crate) struct PrepareOptions<'a> {
    /// `Head` keeps the historical preference behaviour; an explicit creation
    /// passes what the caller confirmed.
    pub base: WorktreeBase,
    /// An explicit branch name is used exactly as given: a conflict is an error.
    pub branch: Option<&'a str>,
    /// An explicit creation must fail outside a repository, never start there.
    pub require_repository: bool,
}

impl<'a> Default for PrepareOptions<'a> {
    fn default() -> Self {
        Self { base: WorktreeBase::Head, branch: None, require_repository: false }
    }
}

/// One local session that keeps a worktree in use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RunningSession {
    pub session_id: String,
    pub directory: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    pub main_checkout: String,
    pub worktree_path: String,
    pub branch: String,
    /// `unprepared` until a saved command exits successfully in this worktree.
    pub environment: String,
    /// The directory is gone, usually removed by another tool. Cleanup then only
    /// forgets the record (and prunes Git's bookkeeping); there is nothing to delete.
    pub missing: bool,
}

/// The ledger row the user saw. An action to forget a missing checkout must
/// never switch to deleting a directory that has since come back.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupTarget {
    pub main_checkout: String,
    pub branch: String,
    pub missing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareCommand {
    pub main_checkout: String,
    pub command: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultBase {
    pub main_checkout: String,
    /// Empty when the repository follows its remote trunk.
    pub reference: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub removed: bool,
    pub needs_confirmation: bool,
    pub detail: String,
}

/// `Ok(None)` means `directory` is not inside a Git repository: start there.
/// A repository whose `git` is missing or refuses the add is `Err`.
///
/// This is the entry point for the stored launch preference: it keeps the
/// historical "current commit" base and tolerates a plain directory.
pub(crate) fn prepare_worktree(
    db: &Database,
    directory: &Path,
    task_text: Option<&str>,
) -> Result<Option<PreparedWorktree>, String> {
    prepare_worktree_with(db, directory, task_text, &PrepareOptions::default(), &mut |_| {})
}

/// Create a worktree from a resolved base. `require_repository` marks an explicit
/// creation, which must never fall back to starting in the given directory.
pub(crate) fn prepare_worktree_with(
    db: &Database,
    directory: &Path,
    task_text: Option<&str>,
    options: &PrepareOptions<'_>,
    progress: &mut dyn FnMut(WorktreeProgress),
) -> Result<Option<PreparedWorktree>, String> {
    if crate::git_context::main_checkout(directory).is_none() {
        if options.require_repository {
            return Err("这个目录不是 Git 仓库，不能新建工作树。".into());
        }
        return Ok(None);
    }
    let git = find_git().ok_or_else(|| "找不到 Git，无法新建工作树。".to_string())?;
    prepare_with(&git, db, directory, task_text, options, progress)
}

fn prepare_with(
    git: &Path,
    db: &Database,
    directory: &Path,
    task_text: Option<&str>,
    options: &PrepareOptions<'_>,
    progress: &mut dyn FnMut(WorktreeProgress),
) -> Result<Option<PreparedWorktree>, String> {
    let _guard = CREATE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(main) = crate::git_context::main_checkout(directory) else {
        if options.require_repository {
            return Err("这个目录不是 Git 仓库，不能新建工作树。".into());
        }
        return Ok(None);
    };
    if !git.is_file() {
        return Err("找不到 Git，无法新建工作树。".into());
    }
    let main = main.canonicalize().unwrap_or(main);
    let parent = main.parent().filter(|path| !path.as_os_str().is_empty()).ok_or_else(|| {
        "无法在主检出同级创建工作树。".to_string()
    })?;
    let repo_name = repository_name(&main).ok_or_else(|| "无法确定仓库目录名。".to_string())?;
    // The base is resolved once here and pinned to its commit, so a ref that
    // moves after the preview cannot change where the worktree starts.
    let commit = match &options.base {
        WorktreeBase::Head => {
            let commit = git_ok(git, directory, &["rev-parse", "--verify", "HEAD"])?;
            if !is_commit_oid(&commit) {
                return Err("Git 无法创建工作树：无法读取当前提交。".into());
            }
            commit
        }
        base => match resolve_base(git, directory, base, default_base_for_main(db, &main)?.as_deref())? {
            BaseResolution::Resolved { commit, .. } => commit,
            BaseResolution::Unavailable { reason, candidates } => {
                return Err(base_unavailable_message(&reason, &candidates));
            }
        },
    };
    let existing = branch_names(git, directory)?;
    let branch = match options.branch.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => {
            if !ref_ok(git, directory, name) {
                return Err(format!("Git 无法创建工作树：分支名“{name}”不可用。"));
            }
            if existing.contains(name) {
                return Err(format!("分支“{name}”已存在，请换一个名称。"));
            }
            name.to_owned()
        }
        None => unique_branch(&branch_base(task_text, repo_name), &existing),
    };
    let path = unique_sibling(parent, &main, repo_name, &branch)?;
    // Git for Windows cannot use canonical \\?\ paths as worktree arguments.
    // Keep canonical paths for identity/IO and normalize only at the CLI boundary.
    let path_text = crate::launch::terminal_path(&path)?;
    let created = git_output(git, directory, &["worktree", "add", "--quiet", "-b", &branch, &path_text, &commit])?;
    if !created.status.success() {
        discard_incomplete(git, directory, &path, &main);
        return Err(command_failure("Git 无法创建工作树", &created.stderr, &created.stdout));
    }
    let directory = path.canonicalize().map_err(|_| "新建的工作树目录不可用。".to_string())?;
    if directory == main {
        return Err("Git 无法创建工作树：新目录与主检出相同。".into());
    }
    if let Err(error) = record(db, &main, &directory, &branch) {
        discard_incomplete(git, &main, &directory, &main);
        return Err(error);
    }
    progress(WorktreeProgress::Preparing { directory: directory.clone(), branch: branch.clone() });
    Ok(Some(PreparedWorktree { directory, branch, main_checkout: main }))
}

/// Resume a creation that is already recorded. The ledger row and the directory
/// are authoritative, so a retry reuses the same branch and allocates nothing.
pub(crate) fn retry_prepare(db: &Database, directory: &Path) -> Result<PreparedWorktree, String> {
    let record = find_ledger(db, directory)?;
    let path = PathBuf::from(&record.worktree_path);
    if !path.is_dir() {
        return Err("已创建的工作树目录不存在，请重新创建工作树。".into());
    }
    Ok(PreparedWorktree {
        directory: path,
        branch: record.branch,
        main_checkout: PathBuf::from(&record.main_checkout),
    })
}

pub(crate) fn recorded_worktrees(db: &Database) -> Result<Vec<WorktreeRecord>, String> {
    db.with_connection(|conn| {
        ensure_ledger(conn)?;
        let mut statement = conn
            .prepare("SELECT main_checkout, worktree_path, branch, environment FROM worktree_ledger ORDER BY created_at, worktree_path")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                let worktree_path: String = row.get(1)?;
                let missing = matches!(Path::new(&worktree_path).try_exists(), Ok(false));
                Ok(WorktreeRecord {
                    main_checkout: row.get(0)?,
                    worktree_path,
                    branch: row.get(2)?,
                    environment: row.get(3)?,
                    missing,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
    })
}

/// Record the worktree that was just created. Callers only reach this after Git
/// created the directory at a path that did not exist, so a row already stored
/// for the same path belongs to a worktree whose directory is gone (removed by
/// another tool or by hand). That row describes nothing live: the new creation
/// replaces it instead of failing on the primary key, which would otherwise
/// block the same branch name until the stale row was forgotten by hand.
fn record(db: &Database, main: &Path, worktree: &Path, branch: &str) -> Result<(), String> {
    let main = main.to_str().ok_or("主检出路径文字编码无法识别")?;
    let worktree = worktree.to_str().ok_or("工作树路径文字编码无法识别")?;
    let created_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs() as i64);
    db.with_connection(|conn| {
        ensure_ledger(conn)?;
        conn.execute(
            "INSERT INTO worktree_ledger (worktree_path, main_checkout, branch, created_at, environment) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(worktree_path) DO UPDATE SET
               main_checkout = excluded.main_checkout,
               branch = excluded.branch,
               created_at = excluded.created_at,
               environment = excluded.environment",
            params![worktree, main, branch, created_at, ENVIRONMENT_UNPREPARED],
        )
        .map_err(|error| format!("无法记录工作树：{error}"))?;
        Ok(())
    })
}

/// Run declarative ignored-file copies and the repository's saved command in a
/// worktree that was just created. No saved command leaves the ledger row
/// unprepared and still lets the session start. A non-zero exit keeps the
/// worktree and refuses to start the CLI.
pub(crate) fn finish_prepare(db: &Database, created: &PreparedWorktree) -> Result<(), String> {
    finish_prepare_with_progress(db, created, &mut |_| {})
}

/// Streaming variant of [`finish_prepare`] that reports copy summary and live
/// stdout/stderr lines from the prepare command through `progress`.
pub(crate) fn finish_prepare_with_progress(
    db: &Database,
    created: &PreparedWorktree,
    progress: &mut dyn FnMut(WorktreeProgress),
) -> Result<(), String> {
    let copy_paths = copy_files_for_main(db, &created.main_checkout)?;
    if !copy_paths.is_empty() {
        let summary = copy_ignored_files(&created.main_checkout, &created.directory, &copy_paths);
        progress(WorktreeProgress::CopySummary {
            directory: created.directory.clone(),
            branch: created.branch.clone(),
            summary,
        });
    }
    let Some(command) = prepare_command_for_main(db, &created.main_checkout)? else {
        return Ok(());
    };
    run_prepare_command_streaming(&created.directory, &command, |line| {
        progress(WorktreeProgress::PrepareLog {
            directory: created.directory.clone(),
            branch: created.branch.clone(),
            line,
        });
    })?;
    set_environment(db, &created.directory, ENVIRONMENT_PREPARED)
}

/// Saved repo-scoped relative ignored-file paths to copy into newly created worktrees.
/// A directory that is not a Git checkout returns an empty list.
pub fn read_copy_files(db: &Database, directory: &Path) -> Result<Vec<String>, String> {
    let Ok(main) = canonical_main(directory) else {
        return Ok(Vec::new());
    };
    copy_files_for_main(db, &main)
}

/// Store the repository's declarative ignored-file copy list, keyed by its
/// canonical main checkout. Empty list clears the row. Rejects absolute paths,
/// traversal segments, control characters, and `.git` metadata paths.
pub fn write_copy_files(db: &Database, directory: &Path, paths: &[String]) -> Result<WorktreeCopyFiles, String> {
    let main = crate::git_context::main_checkout(directory)
        .ok_or("这个目录不是 Git 仓库，不能保存工作树复制文件清单。")?
        .canonicalize()
        .map_err(|_| "主检出目录不可用。".to_string())?;
    let mut normalized = Vec::new();
    let mut seen = HashSet::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clean = normalize_copy_relative_path(trimmed)?;
        if seen.insert(clean.clone()) {
            if normalized.len() >= MAX_COPY_PATHS {
                return Err(format!("工作树复制文件清单最多保存 {MAX_COPY_PATHS} 条路径。"));
            }
            normalized.push(clean);
        }
    }
    let key = path_key(&main)?;
    db.with_connection(|conn| {
        ensure_copy_files(conn)?;
        if normalized.is_empty() {
            conn.execute(&format!("DELETE FROM {COPY_FILES_TABLE} WHERE main_checkout = ?1"), [&key])
                .map_err(|error| error.to_string())?;
        } else {
            let json = serde_json::to_string(&normalized).map_err(|error| error.to_string())?;
            conn.execute(
                &format!(
                    "INSERT INTO {COPY_FILES_TABLE} (main_checkout, paths_json) VALUES (?1, ?2)
                     ON CONFLICT(main_checkout) DO UPDATE SET paths_json = excluded.paths_json"
                ),
                params![key, json],
            )
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    })?;
    Ok(WorktreeCopyFiles { main_checkout: key, paths: normalized })
}

fn copy_files_for_main(db: &Database, main: &Path) -> Result<Vec<String>, String> {
    let key = path_key(main)?;
    db.with_connection(|conn| {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [COPY_FILES_TABLE],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if exists == 0 {
            return Ok(Vec::new());
        }
        let value: Option<String> = conn
            .query_row(&format!("SELECT paths_json FROM {COPY_FILES_TABLE} WHERE main_checkout = ?1"), [key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        let Some(raw) = value else {
            return Ok(Vec::new());
        };
        let parsed: Vec<String> = serde_json::from_str(&raw).map_err(|error| format!("无法解析工作树复制清单：{error}"))?;
        Ok(parsed)
    })
}

fn normalize_copy_relative_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.chars().count() > MAX_COPY_PATH_CHARS {
        return Err(format!("复制路径无效或过长：{raw}"));
    }
    if raw.chars().any(char::is_control) {
        return Err(format!("复制路径包含控制字符：{raw}"));
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(format!("复制路径必须是仓库内相对路径，不能是绝对路径：{raw}"));
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("复制路径必须是仓库内相对路径，不能包含盘符：{raw}"));
    }
    let normalized = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(part) => {
                let text = part.to_str().ok_or_else(|| format!("复制路径编码无法识别：{raw}"))?;
                if text.is_empty() {
                    return Err(format!("复制路径无效：{raw}"));
                }
                parts.push(text);
            }
            _ => return Err(format!("复制路径不能包含上级目录或非相对片段：{raw}")),
        }
    }
    if parts.is_empty() {
        return Err(format!("复制路径无效：{raw}"));
    }
    if parts[0].eq_ignore_ascii_case(".git") {
        return Err(format!("不允许复制 .git 目录内的文件：{raw}"));
    }
    Ok(parts.join("/"))
}

fn has_symlink_component(root: &Path, relative: &str) -> bool {
    let mut current = root.to_path_buf();
    for segment in relative.split('/') {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return true,
            Ok(_) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => return false,
            Err(_) => return true,
        }
    }
    false
}

fn is_git_tracked(git: &Path, repo_dir: &Path, rel: &str) -> Result<bool, String> {
    let output = git_output(git, repo_dir, &["ls-files", "--error-unmatch", "--", rel])?;
    Ok(output.status.success())
}

fn copy_ignored_files(main_checkout: &Path, worktree_dir: &Path, paths: &[String]) -> WorktreeCopySummary {
    let mut summary = WorktreeCopySummary::default();
    let main_clean = crate::launch::terminal_path(main_checkout)
        .map(PathBuf::from)
        .unwrap_or_else(|_| main_checkout.to_path_buf());
    let wt_clean = crate::launch::terminal_path(worktree_dir)
        .map(PathBuf::from)
        .unwrap_or_else(|_| worktree_dir.to_path_buf());
    let git = find_git();

    for raw in paths {
        let rel = match normalize_copy_relative_path(raw.trim()) {
            Ok(rel) => rel,
            Err(reason) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: raw.clone(),
                    status: "skipped_unsafe".into(),
                    reason: Some(reason),
                });
                continue;
            }
        };

        if has_symlink_component(&main_clean, &rel) {
            summary.skipped.push(WorktreeCopyOutcome {
                path: rel,
                status: "skipped_unsafe".into(),
                reason: Some("源路径或其上级目录包含符号链接，已拒绝复制。".into()),
            });
            continue;
        }

        let src = main_clean.join(&rel);
        match std::fs::symlink_metadata(&src) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    summary.skipped.push(WorktreeCopyOutcome {
                        path: rel,
                        status: "skipped_unsafe".into(),
                        reason: Some("源路径为符号链接，已拒绝复制。".into()),
                    });
                    continue;
                }
                if !meta.file_type().is_file() {
                    summary.skipped.push(WorktreeCopyOutcome {
                        path: rel,
                        status: "skipped_unsafe".into(),
                        reason: Some("源路径不是普通文件，已跳过。".into()),
                    });
                    continue;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_missing".into(),
                    reason: Some("主检出中不存在该文件，已跳过。".into()),
                });
                continue;
            }
            Err(err) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "failed".into(),
                    reason: Some(format!("无法读取源文件信息：{err}")),
                });
                continue;
            }
        }

        match safe_fs::resolve_target(&main_clean, &src, Expect::File) {
            Ok(Resolved::Inside(_)) => {}
            Ok(Resolved::Outside(_)) | Err(_) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_unsafe".into(),
                    reason: Some("源路径超出主检出目录或位于受保护目录，已拒绝复制。".into()),
                });
                continue;
            }
        }

        let Some(git_bin) = git.as_deref() else {
            summary.skipped.push(WorktreeCopyOutcome {
                path: rel,
                status: "skipped_unsafe".into(),
                reason: Some("找不到 Git，无法核验文件是否已被跟踪，已跳过。".into()),
            });
            continue;
        };

        let tracked_main = is_git_tracked(git_bin, main_checkout, &rel).unwrap_or(true);
        let tracked_wt = is_git_tracked(git_bin, worktree_dir, &rel).unwrap_or(true);
        if tracked_main || tracked_wt {
            summary.skipped.push(WorktreeCopyOutcome {
                path: rel,
                status: "skipped_tracked".into(),
                reason: Some("该路径已被 Git 跟踪，已跳过以避免覆盖仓库文件。".into()),
            });
            continue;
        }

        let bytes = match safe_fs::read_regular_bytes(&src, MAX_COPY_FILE_BYTES) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_missing".into(),
                    reason: Some("主检出中不存在该文件，已跳过。".into()),
                });
                continue;
            }
            Err(ReadRefusal::Symlink) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_unsafe".into(),
                    reason: Some("源路径为符号链接，已拒绝复制。".into()),
                });
                continue;
            }
            Err(ReadRefusal::NotFile) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_unsafe".into(),
                    reason: Some("源路径不是普通文件，已跳过。".into()),
                });
                continue;
            }
            Err(ReadRefusal::TooLarge) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_unsafe".into(),
                    reason: Some("源文件超过 16 MiB 限制，已跳过。".into()),
                });
                continue;
            }
            Err(ReadRefusal::Failed) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "failed".into(),
                    reason: Some("读取源文件失败。".into()),
                });
                continue;
            }
        };

        if has_symlink_component(&wt_clean, &rel) {
            summary.skipped.push(WorktreeCopyOutcome {
                path: rel,
                status: "skipped_unsafe".into(),
                reason: Some("目标路径或其上级目录包含符号链接，已拒绝写入。".into()),
            });
            continue;
        }

        let dst = wt_clean.join(&rel);
        match safe_fs::resolve_target(&wt_clean, &dst, Expect::FileOrNew) {
            Ok(Resolved::Inside(_)) => {}
            Ok(Resolved::Outside(_)) | Err(_) => {
                summary.skipped.push(WorktreeCopyOutcome {
                    path: rel,
                    status: "skipped_unsafe".into(),
                    reason: Some("目标路径超出工作树目录或位于受保护目录，已拒绝写入。".into()),
                });
                continue;
            }
        }

        match safe_fs::write_bytes_atomic(&dst, &bytes) {
            Ok(()) => summary.copied.push(rel),
            Err(error) => summary.skipped.push(WorktreeCopyOutcome {
                path: rel,
                status: "failed".into(),
                reason: Some(error),
            }),
        }
    }

    summary
}

/// The saved command for the repository that contains `directory`, if any.
/// A directory that is not a Git checkout has none.
pub fn read_prepare_command(db: &Database, directory: &Path) -> Result<Option<String>, String> {
    let Ok(main) = canonical_main(directory) else {
        return Ok(None);
    };
    prepare_command_for_main(db, &main)
}

/// Store at most one command for the repository, keyed by its canonical main checkout.
/// An empty command clears the row. Nothing is written into the repository.
pub fn write_prepare_command(db: &Database, directory: &Path, command: &str) -> Result<PrepareCommand, String> {
    if command.contains('\0') {
        return Err("环境准备命令无效。".into());
    }
    let trimmed = command.trim();
    if trimmed.chars().count() > 4_000 {
        return Err("环境准备命令过长。".into());
    }
    let main = canonical_main(directory)?;
    let key = path_key(&main)?;
    db.with_connection(|conn| {
        ensure_prepare(conn)?;
        if trimmed.is_empty() {
            conn.execute("DELETE FROM worktree_prepare WHERE main_checkout = ?1", [&key])
                .map_err(|error| error.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO worktree_prepare (main_checkout, command) VALUES (?1, ?2)
                 ON CONFLICT(main_checkout) DO UPDATE SET command = excluded.command",
                params![key, trimmed],
            )
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    })?;
    Ok(PrepareCommand { main_checkout: key, command: trimmed.to_owned() })
}

/// The saved default base for the repository that contains `directory`, if any.
/// A directory that is not a Git checkout has none.
pub fn read_default_base(db: &Database, directory: &Path) -> Result<Option<String>, String> {
    let Some(main) = crate::git_context::main_checkout(directory) else {
        return Ok(None);
    };
    let Ok(main) = main.canonicalize() else {
        return Ok(None);
    };
    default_base_for_main(db, &main)
}

/// Store at most one default base for the repository, keyed by its canonical main
/// checkout. The ref must resolve to a commit now, so a typo is refused here
/// instead of surfacing at the next creation. An empty value clears the row and
/// the repository follows its remote trunk again. Nothing is written into Git.
pub fn write_default_base(db: &Database, directory: &Path, reference: &str) -> Result<DefaultBase, String> {
    let trimmed = reference.trim();
    let main = crate::git_context::main_checkout(directory)
        .ok_or("这个目录不是 Git 仓库，不能保存默认基点。")?
        .canonicalize()
        .map_err(|_| "主检出目录不可用。".to_string())?;
    if !trimmed.is_empty() {
        if trimmed.starts_with('-')
            || trimmed.chars().count() > 255
            || trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        {
            return Err("默认基点无效。".into());
        }
        let git = find_git().ok_or_else(|| "找不到 Git，无法检查默认基点。".to_string())?;
        if rev_parse_commit(&git, &main, trimmed)?.is_none() {
            return Err(format!("基点 {trimmed} 不存在或无法解析为提交。"));
        }
    }
    let key = path_key(&main)?;
    db.with_connection(|conn| {
        ensure_default_base(conn)?;
        if trimmed.is_empty() {
            conn.execute(&format!("DELETE FROM {DEFAULT_BASE_TABLE} WHERE main_checkout = ?1"), [&key])
                .map_err(|error| error.to_string())?;
        } else {
            conn.execute(
                &format!(
                    "INSERT INTO {DEFAULT_BASE_TABLE} (main_checkout, reference) VALUES (?1, ?2)
                     ON CONFLICT(main_checkout) DO UPDATE SET reference = excluded.reference"
                ),
                params![key, trimmed],
            )
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    })?;
    Ok(DefaultBase { main_checkout: key, reference: trimmed.to_owned() })
}

fn default_base_for_main(db: &Database, main: &Path) -> Result<Option<String>, String> {
    let key = path_key(main)?;
    db.with_connection(|conn| {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [DEFAULT_BASE_TABLE],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if exists == 0 {
            return Ok(None);
        }
        let value: Option<String> = conn
            .query_row(&format!("SELECT reference FROM {DEFAULT_BASE_TABLE} WHERE main_checkout = ?1"), [key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(value.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty()))
    })
}

/// Read-only preflight check before closing a session or cleaning up a worktree.
/// Never writes to Git or disk. Main checkouts and worktrees not in `worktree_ledger`
/// return `managed: false`.
pub fn inspect_worktree_cleanup(
    db: &Database,
    path: &Path,
    exclude_session_id: Option<&str>,
) -> Result<WorktreeCleanupInspection, String> {
    inspect_worktree_cleanup_with_sessions(db, path, exclude_session_id, &running_local_sessions())
}

pub(crate) fn inspect_worktree_cleanup_with_sessions(
    db: &Database,
    path: &Path,
    exclude_session_id: Option<&str>,
    sessions: &[RunningSession],
) -> Result<WorktreeCleanupInspection, String> {
    let Some(record) = ledger_entry_for_inspection(db, path)? else {
        let context = crate::git_context::read(path);
        return Ok(WorktreeCleanupInspection {
            managed: false,
            worktree_path: path.to_string_lossy().into_owned(),
            main_checkout: context.as_ref().and_then(|ctx| ctx.main_checkout.clone()),
            branch: context.and_then(|ctx| ctx.branch),
            missing: matches!(path.try_exists(), Ok(false)),
            other_running_sessions: Vec::new(),
            dirty_files: Vec::new(),
            unmerged_commits: Vec::new(),
            clean_and_merged: false,
            detail: Some("这个目录不是 Cliora 创建的工作树，不能清理。".into()),
        });
    };

    let worktree = PathBuf::from(&record.worktree_path);
    let main = PathBuf::from(&record.main_checkout);
    if same_path(&worktree, &main) {
        return Ok(WorktreeCleanupInspection {
            managed: false,
            worktree_path: record.worktree_path,
            main_checkout: Some(record.main_checkout),
            branch: Some(record.branch),
            missing: false,
            other_running_sessions: Vec::new(),
            dirty_files: Vec::new(),
            unmerged_commits: Vec::new(),
            clean_and_merged: false,
            detail: Some("主检出不能清理。".into()),
        });
    }

    let missing = matches!(worktree.try_exists(), Ok(false));
    let root = if missing {
        worktree.clone()
    } else {
        let resolved = worktree
            .canonicalize()
            .map_err(|_| "无法读取工作树目录，不能检查清理状态。请检查目录权限后重试。".to_string())?;
        if main.canonicalize().ok().as_deref() == Some(resolved.as_path()) {
            return Ok(WorktreeCleanupInspection {
                managed: false,
                worktree_path: record.worktree_path,
                main_checkout: Some(record.main_checkout),
                branch: Some(record.branch),
                missing: false,
                other_running_sessions: Vec::new(),
                dirty_files: Vec::new(),
                unmerged_commits: Vec::new(),
                clean_and_merged: false,
                detail: Some("主检出不能清理。".into()),
            });
        }
        resolved
    };

    let other_running_sessions: Vec<String> = sessions
        .iter()
        .filter(|session| exclude_session_id != Some(session.session_id.as_str()))
        .filter(|session| same_or_inside(&session.directory, &root))
        .map(|session| session.session_id.clone())
        .collect();

    let git = find_git().ok_or_else(|| "找不到 Git，无法检查工作树状态。".to_string())?;
    let dirty_files = if missing { Vec::new() } else { dirty_lines(&git, &worktree)? };
    let unmerged_commits = if main.is_dir() {
        unmerged_lines(&git, &main, &record.branch)?
    } else {
        Vec::new()
    };
    let clean_and_merged =
        other_running_sessions.is_empty() && dirty_files.is_empty() && unmerged_commits.is_empty();
    let detail = if !other_running_sessions.is_empty() {
        Some(format!(
            "工作树仍被运行中的会话 {} 使用。",
            other_running_sessions.join("、")
        ))
    } else if !dirty_files.is_empty() || !unmerged_commits.is_empty() {
        Some(discard_detail(&dirty_files, &unmerged_commits))
    } else {
        None
    };

    Ok(WorktreeCleanupInspection {
        managed: true,
        worktree_path: record.worktree_path,
        main_checkout: Some(record.main_checkout),
        branch: Some(record.branch),
        missing,
        other_running_sessions,
        dirty_files,
        unmerged_commits,
        clean_and_merged,
        detail,
    })
}

/// Remove one ledger worktree. Paths that are not in the ledger, including the
/// main checkout and worktrees Cliora did not create, are refused before git runs.
/// A worktree a running local session still sits in is refused before any Git
/// write: ending that session is the only safe next step.
pub fn cleanup_worktree(db: &Database, path: &Path, confirm: bool, expected: Option<&CleanupTarget>) -> Result<CleanupReport, String> {
    cleanup_worktree_with_sessions(db, path, confirm, expected, &running_local_sessions())
}

/// Running local sessions and their directories, read from the session host.
fn running_local_sessions() -> Vec<RunningSession> {
    crate::session_host::list()
        .into_iter()
        .filter(|session| session.running && session.remote_session_id.is_none())
        .map(|session| RunningSession { session_id: session.id, directory: PathBuf::from(session.directory) })
        .chain(crate::acp::running_local_directories().into_iter().map(|(session_id, directory)| RunningSession { session_id, directory }))
        .filter(|session| !session.directory.as_os_str().is_empty())
        .collect()
}

/// `sessions` is injected so the running-session guard is testable without a live PTY.
pub(crate) fn cleanup_worktree_with_sessions(
    db: &Database,
    path: &Path,
    confirm: bool,
    expected: Option<&CleanupTarget>,
    sessions: &[RunningSession],
) -> Result<CleanupReport, String> {
    let record = find_ledger(db, path)?;
    let worktree = PathBuf::from(&record.worktree_path);
    let main = PathBuf::from(&record.main_checkout);
    if same_path(&worktree, &main) {
        return Err("主检出不能清理。".into());
    }
    let missing = matches!(worktree.try_exists(), Ok(false));
    if expected.is_some_and(|target| {
        target.missing != missing || target.branch != record.branch || target.main_checkout != record.main_checkout
            || Path::new(&record.worktree_path) != path
    }) {
        return Err("工作树目录或分支已变化，请刷新列表后重新检查。".into());
    }
    let git = find_git().ok_or_else(|| "找不到 Git，无法清理工作树。".to_string())?;
    // A missing directory leaves the ledger, branch and Git bookkeeping.
    if missing {
        return forget_missing_worktree(db, &git, &record, &worktree, &main, confirm, sessions);
    }
    // A path that exists but cannot be resolved cannot be proven unrelated to a
    // session, so it is reported instead of deleted: a wrong delete loses work silently.
    let Some(root) = worktree.canonicalize().ok() else {
        return Err("无法读取工作树目录，不能清理。请检查目录权限后重试。".into());
    };
    if main.canonicalize().ok().as_deref() == Some(root.as_path()) {
        return Err("主检出不能清理。".into());
    }
    if let Some(session) = sessions.iter().find(|session| same_or_inside(&session.directory, &root)) {
        return Err(format!(
            "工作树仍被运行中的会话 {} 使用，请先结束该会话再清理。",
            session.session_id
        ));
    }
    let dirty = dirty_lines(&git, &worktree)?;
    let commits = unmerged_lines(&git, &main, &record.branch)?;
    if (!dirty.is_empty() || !commits.is_empty()) && !confirm {
        return Ok(CleanupReport {
            removed: false,
            needs_confirmation: true,
            detail: discard_detail(&dirty, &commits),
        });
    }
    delete_worktree(&git, &main, &worktree, &record.branch, !dirty.is_empty(), !commits.is_empty())?;
    forget_ledger(db, &record.worktree_path)?;
    Ok(CleanupReport { removed: true, needs_confirmation: false, detail: String::new() })
}

/// Clear a ledger row whose directory no longer exists. Git's stale worktree entry
/// is pruned so the branch can be deleted; a branch with commits found on no other
/// branch is kept until the user confirms, exactly like a present worktree.
fn forget_missing_worktree(
    db: &Database,
    git: &Path,
    record: &WorktreeRecord,
    worktree: &Path,
    main: &Path,
    confirm: bool,
    sessions: &[RunningSession],
) -> Result<CleanupReport, String> {
    if let Some(session) = sessions.iter().find(|session| same_or_inside(&session.directory, worktree)) {
        return Err(format!(
            "工作树仍被运行中的会话 {} 使用，请先结束该会话再清理。",
            session.session_id
        ));
    }
    // Without the main checkout there is no repository left to tidy.
    if main.is_dir() {
        let commits = unmerged_lines(git, main, &record.branch)?;
        if !commits.is_empty() && !confirm {
            return Ok(CleanupReport {
                removed: false,
                needs_confirmation: true,
                detail: format!("工作树目录已不存在。\n{}", discard_detail(&[], &commits)),
            });
        }
        let _ = git_output(git, main, &["worktree", "prune"]);
        if !record.branch.is_empty() {
            if commits.is_empty() {
                let _ = git_output(git, main, &["branch", "-d", &record.branch]);
            } else {
                let output = git_output(git, main, &["branch", "-D", &record.branch])?;
                if !output.status.success() {
                    return Err(command_failure("Git 无法删除未合并的分支", &output.stderr, &output.stdout));
                }
            }
        }
    }
    forget_ledger(db, &record.worktree_path)?;
    Ok(CleanupReport { removed: true, needs_confirmation: false, detail: String::new() })
}

/// Whether `child` is `root` itself or lies inside it. Comparison uses canonical
/// paths when available and compares component by component either way, so a
/// sibling such as `repo-other` never matches `repo`.
fn same_or_inside(child: &Path, root: &Path) -> bool {
    let child = child.canonicalize().unwrap_or_else(|_| child.to_path_buf());
    let mut actual = child.components();
    for expected in root.components() {
        match actual.next() {
            Some(component) if same_component(component, expected) => {}
            _ => return false,
        }
    }
    true
}

fn same_component(left: std::path::Component<'_>, right: std::path::Component<'_>) -> bool {
    if cfg!(windows) {
        left.as_os_str().to_string_lossy().eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    } else {
        left == right
    }
}

fn canonical_main(directory: &Path) -> Result<PathBuf, String> {
    let main = crate::git_context::main_checkout(directory).ok_or("这个目录不是 Git 仓库，不能保存环境准备命令。")?;
    main.canonicalize().map_err(|_| "主检出目录不可用。".to_string())
}

fn prepare_command_for_main(db: &Database, main: &Path) -> Result<Option<String>, String> {
    let key = path_key(main)?;
    db.with_connection(|conn| {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'worktree_prepare'",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if exists == 0 {
            return Ok(None);
        }
        let value: Option<String> = conn
            .query_row("SELECT command FROM worktree_prepare WHERE main_checkout = ?1", [key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(value.filter(|text| !text.trim().is_empty()))
    })
}

fn set_environment(db: &Database, worktree: &Path, environment: &str) -> Result<(), String> {
    let key = path_key(worktree)?;
    db.with_connection(|conn| {
        ensure_ledger(conn)?;
        let updated = conn
            .execute("UPDATE worktree_ledger SET environment = ?1 WHERE worktree_path = ?2", params![environment, key])
            .map_err(|error| error.to_string())?;
        if updated == 0 {
            return Err("无法记录工作树的环境准备结果。".into());
        }
        Ok(())
    })
}

fn run_prepare_command_streaming(
    cwd: &Path,
    command: &str,
    mut on_line: impl FnMut(String),
) -> Result<(), String> {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    let mut cmd = prepare_shell(command);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|error| format!("环境准备失败：无法运行命令：{error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (tx, rx) = mpsc::sync_channel::<(bool, String)>(128);
    let stdout_handle = stdout.map(|pipe| {
        let sender = tx.clone();
        std::thread::spawn(move || read_bounded_lines(pipe, false, sender))
    });
    let stderr_handle = stderr.map(|pipe| {
        let sender = tx.clone();
        std::thread::spawn(move || read_bounded_lines(pipe, true, sender))
    });
    drop(tx);

    let mut emitted = 0usize;
    let mut truncated_notified = false;
    let mut stdout_tail = VecDeque::new();
    let mut stdout_tail_chars = 0usize;
    let mut stderr_tail = VecDeque::new();
    let mut stderr_tail_chars = 0usize;

    for (is_stderr, line) in rx {
        if is_stderr {
            push_tail_line(&mut stderr_tail, &mut stderr_tail_chars, &line, MAX_PREPARE_TAIL_CHARS);
        } else {
            push_tail_line(&mut stdout_tail, &mut stdout_tail_chars, &line, MAX_PREPARE_TAIL_CHARS);
        }
        if emitted < MAX_PREPARE_LOG_LINES {
            emitted += 1;
            on_line(line);
        } else if !truncated_notified {
            truncated_notified = true;
            on_line("…准备日志已达到显示上限，后续输出已省略".into());
        }
    }

    if let Some(handle) = stdout_handle {
        let _ = handle.join();
    }
    if let Some(handle) = stderr_handle {
        let _ = handle.join();
    }

    let status = child
        .wait()
        .map_err(|error| format!("环境准备失败：等待命令退出失败：{error}"))?;
    if status.success() {
        return Ok(());
    }
    let code = status.code().map(|code| code.to_string()).unwrap_or_else(|| "未知".into());
    let stderr_text = join_tail(&stderr_tail);
    let stdout_text = join_tail(&stdout_tail);
    let detail = command_failure(&format!("环境准备失败（退出码 {code}）"), &stderr_text, &stdout_text);
    Err(detail)
}

fn push_tail_line(tail: &mut VecDeque<String>, tail_chars: &mut usize, line: &str, max_chars: usize) {
    let mut entry = line.to_string();
    let mut len = entry.chars().count();
    if len > max_chars {
        let skip = len - max_chars;
        entry = entry.chars().skip(skip).collect();
        len = max_chars;
    }
    if !tail.is_empty() {
        *tail_chars += 1;
    }
    tail.push_back(entry);
    *tail_chars += len;
    while *tail_chars > max_chars && tail.len() > 1 {
        if let Some(removed) = tail.pop_front() {
            *tail_chars = tail_chars.saturating_sub(removed.chars().count() + 1);
        }
    }
}

fn join_tail(tail: &VecDeque<String>) -> String {
    let mut out = String::new();
    for (idx, line) in tail.iter().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(line);
    }
    out
}

fn read_bounded_lines<R: Read>(pipe: R, is_stderr: bool, sender: mpsc::SyncSender<(bool, String)>) {
    let mut reader = BufReader::new(pipe);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut total_read = 0usize;
        let mut hit_eof = false;
        loop {
            match reader.fill_buf() {
                Ok([]) => {
                    hit_eof = true;
                    break;
                }
                Ok(chunk) => {
                    let newline_pos = chunk.iter().position(|&b| b == b'\n');
                    let take = match newline_pos {
                        Some(pos) => pos + 1,
                        None => chunk.len(),
                    };
                    let remaining_cap = MAX_RAW_LINE_BYTES.saturating_sub(buf.len());
                    let copy_len = take.min(remaining_cap);
                    if copy_len > 0 {
                        buf.extend_from_slice(&chunk[..copy_len]);
                    }
                    total_read += take;
                    reader.consume(take);
                    if newline_pos.is_some() {
                        break;
                    }
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(_) => {
                    hit_eof = true;
                    break;
                }
            }
        }
        if total_read == 0 && hit_eof {
            break;
        }
        let text = String::from_utf8_lossy(&buf);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if !trimmed.is_empty() {
            let mut clipped: String = trimmed.chars().take(MAX_PREPARE_LINE_CHARS).collect();
            if trimmed.chars().count() > MAX_PREPARE_LINE_CHARS {
                clipped.push('…');
            }
            if sender.send((is_stderr, clipped)).is_err() {
                break;
            }
        }
        if hit_eof {
            break;
        }
    }
}

fn prepare_shell(command: &str) -> Command {
    let mut child = if cfg!(windows) {
        let mut child = Command::new(std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into()));
        child.arg("/D").arg("/C").arg(command);
        child
    } else {
        let mut child = Command::new("/bin/sh");
        child.arg("-c").arg(command);
        child
    };
    crate::process_environment::apply(&mut child);
    child
}

/// The ledger row for `path`, including a path that moved: the stored path
/// and its canonical form are both compared. `None` means Cliora did not
/// create it, which is not an error.
pub(crate) fn ledger_entry(db: &Database, path: &Path) -> Result<Option<WorktreeRecord>, String> {
    let records = recorded_worktrees(db)?;
    let canon = path.canonicalize().ok();
    Ok(records.into_iter().find(|row| {
        let stored = PathBuf::from(&row.worktree_path);
        stored == path
            || canon.as_ref().is_some_and(|canon| stored == *canon || stored.canonicalize().ok().as_ref() == Some(canon))
    }))
}

/// Match a ledger row for read-only cleanup inspection: checks exact match first,
/// then falls back to a non-main ledger row whose canonical worktree root contains
/// `path` (e.g. a session whose cwd moved into a subdirectory via `cd`).
fn ledger_entry_for_inspection(db: &Database, path: &Path) -> Result<Option<WorktreeRecord>, String> {
    if let Some(exact) = ledger_entry(db, path)? {
        return Ok(Some(exact));
    }
    let records = recorded_worktrees(db)?;
    let candidate = crate::safe_fs::canonical_target(path).unwrap_or_else(|_| path.to_path_buf());
    let mut best: Option<(usize, WorktreeRecord)> = None;
    for row in records {
        let stored = PathBuf::from(&row.worktree_path);
        let main = PathBuf::from(&row.main_checkout);
        if same_path(&stored, &main) {
            continue;
        }
        let root = stored.canonicalize().unwrap_or_else(|_| stored.clone());
        if same_or_inside(&candidate, &root) || (root != stored && same_or_inside(&candidate, &stored)) {
            let depth = root.components().count();
            if best.as_ref().is_none_or(|(best_depth, _)| depth > *best_depth) {
                best = Some((depth, row));
            }
        }
    }
    Ok(best.map(|(_, row)| row))
}

fn find_ledger(db: &Database, path: &Path) -> Result<WorktreeRecord, String> {
    ledger_entry(db, path)?.ok_or_else(|| "这个目录不是 Cliora 创建的工作树，不能清理。".to_string())
}

fn forget_ledger(db: &Database, worktree: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        ensure_ledger(conn)?;
        conn.execute("DELETE FROM worktree_ledger WHERE worktree_path = ?1", [worktree])
            .map_err(|error| error.to_string())?;
        Ok(())
    })
}

fn dirty_lines(git: &Path, worktree: &Path) -> Result<Vec<String>, String> {
    let output = git_output(git, worktree, &["status", "--porcelain", "--untracked-files=all"])?;
    if !output.status.success() {
        return Err(command_failure("Git 无法查看工作树改动", &output.stderr, &output.stdout));
    }
    Ok(output.stdout.lines().map(str::trim_end).filter(|line| !line.is_empty()).take(40).map(str::to_owned).collect())
}

fn unmerged_lines(git: &Path, main: &Path, branch: &str) -> Result<Vec<String>, String> {
    if branch.is_empty() {
        return Ok(Vec::new());
    }
    let exists = git_output(git, main, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])?;
    if !exists.status.success() {
        return Ok(Vec::new());
    }
    let others = branch_names(git, main)?;
    let mut args = vec!["log".to_owned(), "-n".to_owned(), "9".to_owned(), "--pretty=format:%h %s".to_owned(), branch.to_owned()];
    let other_names: Vec<String> = others.into_iter().filter(|name| name != branch).collect();
    if !other_names.is_empty() {
        args.push("--not".to_owned());
        args.extend(other_names);
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = git_output(git, main, &arg_refs)?;
    if !output.status.success() {
        return Err(command_failure("Git 无法查看尚未合并的提交", &output.stderr, &output.stdout));
    }
    Ok(output.stdout.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect())
}

fn discard_detail(dirty: &[String], commits: &[String]) -> String {
    let mut parts = Vec::new();
    if !dirty.is_empty() {
        parts.push(listed("将丢弃未提交的改动：", dirty, "项"));
    }
    if !commits.is_empty() {
        parts.push(listed("将丢弃尚未合并的提交，确认后这些提交不能再从任何分支检出：", commits, "个"));
    }
    parts.join("\n")
}

fn listed(title: &str, lines: &[String], unit: &str) -> String {
    let shown: Vec<&str> = lines.iter().take(8).map(String::as_str).collect();
    let mut text = format!("{title}\n{}", shown.join("\n"));
    if lines.len() > shown.len() {
        text.push_str(&format!("\n…还有 {} {unit}", lines.len() - shown.len()));
    }
    text
}

fn delete_worktree(git: &Path, main: &Path, worktree: &Path, branch: &str, force_tree: bool, drop_unmerged: bool) -> Result<(), String> {
    let path = crate::launch::terminal_path(worktree)?;
    let mut args = vec!["worktree", "remove"];
    if force_tree {
        args.push("--force");
    }
    args.push(&path);
    let output = git_output(git, main, &args)?;
    if !output.status.success() && worktree.exists() {
        return Err(command_failure("Git 无法删除工作树", &output.stderr, &output.stdout));
    }
    if worktree.exists() {
        return Err("Git 无法删除工作树：目录仍在。".into());
    }
    if branch.is_empty() {
        return Ok(());
    }
    if drop_unmerged {
        let output = git_output(git, main, &["branch", "-D", branch])?;
        if !output.status.success() {
            return Err(command_failure("Git 无法删除未合并的分支", &output.stderr, &output.stdout));
        }
        return Ok(());
    }
    let _ = git_output(git, main, &["branch", "-d", branch]);
    Ok(())
}

fn same_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn path_key(path: &Path) -> Result<String, String> {
    path.to_str().map(str::to_owned).ok_or_else(|| "路径文字编码无法识别".to_string())
}

fn ensure_ledger(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {LEDGER_TABLE} (
           worktree_path TEXT PRIMARY KEY NOT NULL,
           main_checkout TEXT NOT NULL,
           branch TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           environment TEXT NOT NULL DEFAULT 'unprepared'
         );"
    ))
    .map_err(|error| error.to_string())?;
    let names = {
        let mut info = conn.prepare(&format!("PRAGMA table_info({LEDGER_TABLE})")).map_err(|error| error.to_string())?;
        let names = info
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        names
    };
    if !names.iter().any(|name| name == "environment") {
        conn.execute(
            &format!("ALTER TABLE {LEDGER_TABLE} ADD COLUMN environment TEXT NOT NULL DEFAULT 'unprepared'"),
            [],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn ensure_prepare(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {PREPARE_TABLE} (
           main_checkout TEXT PRIMARY KEY NOT NULL,
           command TEXT NOT NULL
         );"
    ))
    .map_err(|error| error.to_string())
}

fn ensure_default_base(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {DEFAULT_BASE_TABLE} (
           main_checkout TEXT PRIMARY KEY NOT NULL,
           reference TEXT NOT NULL
         );"
    ))
    .map_err(|error| error.to_string())
}

fn ensure_copy_files(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {COPY_FILES_TABLE} (
           main_checkout TEXT PRIMARY KEY NOT NULL,
           paths_json TEXT NOT NULL
         );"
    ))
    .map_err(|error| error.to_string())
}

fn branch_names(git: &Path, directory: &Path) -> Result<HashSet<String>, String> {
    let output = git_ok(git, directory, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
    Ok(output.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect())
}

fn unique_branch(base: &str, existing: &HashSet<String>) -> String {
    let mut n = 1u32;
    loop {
        let name = if n == 1 { base.to_owned() } else { format!("{base}-{n}") };
        if !existing.contains(&name) {
            return name;
        }
        n += 1;
        if n > 1000 {
            return format!("{base}-{n}");
        }
    }
}

const MAX_AUTO_BRANCH_BYTES: usize = 64;
const MAX_WORKTREE_DIR_BYTES: usize = 64;
/// Windows Git (`setup.c`) caps `$GIT_DIR` (`<main>/.git/worktrees/<name>`) at
/// `PATH_MAX` (~260 bytes) and still appends internal files like `/index.lock`
/// and `/logs/HEAD`. Keep the generated basename comfortably within budget.
const WINDOWS_GIT_DIR_BUDGET_BYTES: usize = 190;

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    &text[..end]
}

fn worktree_dir_byte_budget(parent: &Path, main: &Path) -> usize {
    if !cfg!(windows) {
        return MAX_WORKTREE_DIR_BYTES;
    }
    let main_len = crate::launch::terminal_path(main)
        .map(|text| text.len())
        .unwrap_or_else(|_| main.to_string_lossy().len());
    let parent_len = crate::launch::terminal_path(parent)
        .map(|text| text.len())
        .unwrap_or_else(|_| parent.to_string_lossy().len());
    // `<main>\.git\worktrees\<name>` vs `<parent>\<name>`, reserving 6 bytes for `-1000`.
    let git_dir_room = WINDOWS_GIT_DIR_BUDGET_BYTES.saturating_sub(main_len + "\\.git\\worktrees\\".len() + 6);
    let sibling_room = WINDOWS_GIT_DIR_BUDGET_BYTES.saturating_sub(parent_len + 1 + 6);
    MAX_WORKTREE_DIR_BYTES.min(git_dir_room).min(sibling_room).max(8)
}

fn unique_sibling(parent: &Path, main: &Path, repo_name: &str, branch: &str) -> Result<PathBuf, String> {
    let budget = worktree_dir_byte_budget(parent, main);
    let safe_branch = sanitize_ref(branch);
    let safe_repo = sanitize_ref(repo_name);
    let raw_stem = match (safe_repo.is_empty(), safe_branch.is_empty()) {
        (false, false) => format!("{safe_repo}-{safe_branch}"),
        (false, true) => safe_repo,
        (true, false) => safe_branch,
        (true, true) => "wt".to_owned(),
    };
    let mut stem = truncate_utf8_bytes(&raw_stem, budget)
        .trim_matches(|ch| ch == '-' || ch == '.')
        .to_owned();
    if stem.is_empty() {
        stem = "wt".to_owned();
    }
    for n in 1..=1000u32 {
        let name = if n == 1 { stem.clone() } else { format!("{stem}-{n}") };
        let path = parent.join(&name);
        if !path.exists() {
            return Ok(path);
        }
    }
    Err("无法分配不冲突的工作树目录。".into())
}

fn ref_ok(git: &Path, directory: &Path, name: &str) -> bool {
    git_output(git, directory, &["check-ref-format", "--branch", name])
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// First non-empty line of the task text, or the repository directory name.
fn branch_base(task_text: Option<&str>, repo_name: &str) -> String {
    let line = task_text.and_then(first_line).unwrap_or("");
    let from_task = sanitize_ref(line);
    if !from_task.is_empty() {
        return from_task;
    }
    let from_repo = sanitize_ref(repo_name);
    if !from_repo.is_empty() {
        return from_repo;
    }
    "task".to_owned()
}

fn first_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| !line.is_empty())
}

fn sanitize_ref(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        let next = chars.get(index + 1).copied();
        if (ch == '@' && next == Some('{')) || (ch == '.' && next == Some('.')) {
            push_dash(&mut out);
            index += 2;
            continue;
        }
        if ch.is_control()
            || ch == '\u{7f}'
            || matches!(
                ch,
                ' ' | '~' | '^' | ':' | '?' | '*' | '[' | '\\' | '/'
                    | '，' | '。' | '；' | '：' | '、' | '！' | '？'
                    | '（' | '）' | '【' | '】' | '《' | '》'
                    | '“' | '”' | '‘' | '’' | ',' | ';' | '!'
            )
        {
            push_dash(&mut out);
            index += 1;
            continue;
        }
        out.push(ch);
        index += 1;
    }
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    let mut name = out.trim_matches(|ch| ch == '-' || ch == '.').to_owned();
    while let Some(stripped) = name.strip_suffix(".lock") {
        name = stripped.trim_end_matches(['-', '.']).to_owned();
    }
    // Bound by UTF-8 bytes (not just char count): 72 CJK chars is 216 UTF-8 bytes,
    // which pushes Windows `$GIT_DIR` (`<main>/.git/worktrees/<name>`) past PATH_MAX.
    name = truncate_utf8_bytes(&name, MAX_AUTO_BRANCH_BYTES).to_owned();
    name = name.trim_end_matches(['-', '.']).to_owned();
    while let Some(stripped) = name.strip_suffix(".lock") {
        name = stripped.trim_end_matches(['-', '.']).to_owned();
    }
    if name == "@" || name.eq_ignore_ascii_case("con") || name.eq_ignore_ascii_case("prn") || name.eq_ignore_ascii_case("aux") || name.eq_ignore_ascii_case("nul") {
        return String::new();
    }
    name
}

fn push_dash(out: &mut String) {
    if !out.ends_with('-') {
        out.push('-');
    }
}

struct GitOutput {
    status: std::process::ExitStatus,
    stdout: String,
    stderr: String,
}

fn git_ok(git: &Path, cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_output(git, cwd, args)?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(command_failure("Git 无法创建工作树", &output.stderr, &output.stdout))
    }
}

fn git_output(git: &Path, cwd: &Path, args: &[&str]) -> Result<GitOutput, String> {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    let mut command = Command::new(git);
    crate::process_environment::apply(&mut command);
    // A background preview or cleanup must not flash a console window on Windows.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = command
        .arg("-C")
        .arg(crate::git_status::git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("无法运行 Git：{error}"))?;
    Ok(GitOutput {
        status: output.status,
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    })
}

fn command_failure(prefix: &str, stderr: &str, stdout: &str) -> String {
    let detail = if stderr.is_empty() { stdout } else { stderr };
    let detail: String = detail.chars().take(500).collect();
    if detail.trim().is_empty() {
        format!("{prefix}。")
    } else {
        format!("{prefix}：{}", detail.trim())
    }
}

/// What a creation would start from, resolved without writing anything.
///
/// This keeps the historical two-argument shape for callers that only need the
/// base: the branch proposal then follows an empty task text, exactly what a
/// creation without a task would use.
pub fn base_preview(directory: &Path, base: Option<&WorktreeBase>) -> Result<WorktreeBasePreview, String> {
    base_preview_for(directory, base, None, None)
}

/// The same preview, with the branch a creation would really use for `task_text`.
///
/// The branch is never invented here: it comes from `branch_base` and
/// `unique_branch`, the pair `prepare_with` uses, so what the dialog shows and
/// what the creation allocates are the same rule. `configured_default` is the
/// repository's saved default base, the same value the creation reads.
pub fn base_preview_for(
    directory: &Path,
    base: Option<&WorktreeBase>,
    task_text: Option<&str>,
    configured_default: Option<&str>,
) -> Result<WorktreeBasePreview, String> {
    let git = find_git().ok_or_else(|| "找不到 Git，无法读取工作树基点。".to_string())?;
    let Some(main) = crate::git_context::main_checkout(directory) else {
        return Err("这个目录不是 Git 仓库，不能新建工作树。".into());
    };
    let base = base.cloned().unwrap_or_default();
    let mut preview = preview_of(&base, resolve_base(&git, directory, &base, configured_default)?);
    if base == WorktreeBase::Default {
        preview.configured_default = configured_default.map(str::to_owned);
    }
    fill_preview_candidates(&git, directory, &mut preview);
    // A branch list that cannot be read leaves the branch unknown instead of
    // promising a name the creation might not be able to use.
    let existing = branch_names(&git, directory).ok();
    preview.proposed_branch = existing.as_ref().map(|existing| {
        let repo_name = repository_name(&main).unwrap_or("task");
        unique_branch(&branch_base(task_text, repo_name), existing)
    });
    // The same read answers which names a new branch cannot take.
    preview.branches = existing.map(|names| {
        let mut names: Vec<String> = names.into_iter().collect();
        names.sort();
        names
    }).unwrap_or_default();
    Ok(preview)
}

/// The repository directory name an automatic branch is derived from. The
/// preview and the creation both read it here, so they cannot disagree.
fn repository_name(main: &Path) -> Option<&str> {
    main.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty() && *name != "." && *name != "..")
}

/// Refresh only the selected remote branch. Nothing else is fetched and no
/// reference other than that remote-tracking one is written, so the main
/// checkout, HEAD and every other base stay exactly as they were.
pub fn base_update(
    directory: &Path,
    base: Option<&WorktreeBase>,
    configured_default: Option<&str>,
) -> Result<WorktreeBasePreview, String> {
    let git = find_git().ok_or_else(|| "找不到 Git，无法更新工作树基点。".to_string())?;
    if crate::git_context::main_checkout(directory).is_none() {
        return Err("这个目录不是 Git 仓库，不能更新基点。".into());
    }
    let base = base.cloned().unwrap_or_default();
    let preview = preview_of(&base, resolve_base(&git, directory, &base, configured_default)?);
    if !preview.available {
        return Err(preview.reason.unwrap_or_else(|| "无法确定远程分支基点。".into()));
    }
    let (Some(remote), Some(branch)) = (preview.remote.clone(), preview.branch.clone()) else {
        return Err("只能更新远程分支基点。".into());
    };
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
    let output = git_output(
        &git,
        directory,
        &["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", &remote, &refspec],
    )?;
    if !output.status.success() {
        return Err(command_failure(&format!("更新远程基点 {remote}/{branch} 失败"), &output.stderr, &output.stdout));
    }
    let mut preview = preview_of(&base, resolve_base(&git, directory, &base, configured_default)?);
    if base == WorktreeBase::Default {
        preview.configured_default = configured_default.map(str::to_owned);
    }
    fill_preview_candidates(&git, directory, &mut preview);
    Ok(preview)
}

fn preview_of(base: &WorktreeBase, resolution: BaseResolution) -> WorktreeBasePreview {
    let kind = match base {
        WorktreeBase::Default => "default",
        WorktreeBase::Head => "head",
        WorktreeBase::Reference { .. } => "reference",
    };
    match resolution {
        BaseResolution::Resolved { reference, commit, remote, branch, degraded } => WorktreeBasePreview {
            kind: kind.to_owned(),
            short_commit: Some(commit.chars().take(7).collect()),
            reference: Some(reference),
            commit: Some(commit),
            remote,
            branch,
            proposed_branch: None,
            configured_default: None,
            degraded,
            candidates: Vec::new(),
            branches: Vec::new(),
            available: true,
            reason: None,
        },
        BaseResolution::Unavailable { reason, candidates } => WorktreeBasePreview {
            kind: kind.to_owned(),
            candidates,
            available: false,
            reason: Some(reason),
            ..WorktreeBasePreview::default()
        },
    }
}

/// Resolve the base a new worktree starts from. Read-only: no ref, HEAD or
/// working tree is written. An unidentifiable base is reported together with
/// the candidates to choose from instead of being guessed. A saved repository
/// default replaces the remote trunk for `Default`.
fn resolve_base(
    git: &Path,
    directory: &Path,
    base: &WorktreeBase,
    configured_default: Option<&str>,
) -> Result<BaseResolution, String> {
    match base {
        WorktreeBase::Default => match configured_default {
            Some(reference) => configured_base(git, directory, reference),
            None => default_base(git, directory),
        },
        WorktreeBase::Head => Ok(match rev_parse_commit(git, directory, "HEAD")? {
            Some(commit) => BaseResolution::Resolved {
                reference: "HEAD".into(),
                commit,
                remote: None,
                branch: None,
                degraded: None,
            },
            None => BaseResolution::Unavailable {
                reason: "当前仓库还没有提交，无法确定基点。".into(),
                candidates: Vec::new(),
            },
        }),
        WorktreeBase::Reference { reference } => {
            let reference = reference.trim();
            if reference.is_empty() || reference.starts_with('-') {
                return Ok(BaseResolution::Unavailable { reason: "基点无效。".into(), candidates: Vec::new() });
            }
            match rev_parse_commit(git, directory, reference)? {
                Some(commit) => {
                    let (remote, branch) = split_remote(git, directory, reference)?;
                    Ok(BaseResolution::Resolved { reference: reference.to_owned(), commit, remote, branch, degraded: None })
                }
                None => Ok(BaseResolution::Unavailable {
                    reason: format!("基点 {reference} 不存在或无法解析为提交。"),
                    candidates: Vec::new(),
                }),
            }
        }
    }
}

/// The repository's own default: the remote trunk its remote HEAD points at.
/// Without that, a single unambiguous remote-tracking branch, a single detected
/// remote HEAD, or (with no remote at all) the only local branch. Names such as
/// main or master are never guessed and HEAD is never used as a fallback.
fn default_base(git: &Path, directory: &Path) -> Result<BaseResolution, String> {
    if let Some(reference) = remote_head(git, directory, "origin")? {
        return resolve_tracking(git, directory, &reference, None);
    }
    let remotes = git_lines(git, directory, &["remote"])?;
    let tracking = tracking_branches(git, directory)?;
    if tracking.len() == 1 {
        let reference = tracking[0].clone();
        let note = format!("远程主干未配置，已使用唯一的远程跟踪分支 {reference}。");
        return resolve_tracking(git, directory, &reference, Some(note));
    }
    if !tracking.is_empty() {
        for remote in &remotes {
            if let Some(reference) = remote_head(git, directory, remote)? {
                let note = format!("远程主干未配置，已使用检测到的远程 HEAD {reference}。");
                return resolve_tracking(git, directory, &reference, Some(note));
            }
        }
        return Ok(BaseResolution::Unavailable {
            reason: "无法确定仓库默认的远程主干，请选择基点。".into(),
            candidates: tracking,
        });
    }
    let locals = git_lines(git, directory, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
    if remotes.is_empty() && locals.len() == 1 {
        let reference = locals[0].clone();
        let note = format!("仓库没有远程，已使用唯一的本地分支 {reference}。");
        return resolve_tracking(git, directory, &reference, Some(note));
    }
    if locals.is_empty() {
        return Ok(BaseResolution::Unavailable {
            reason: "仓库还没有提交，无法确定基点。".into(),
            candidates: Vec::new(),
        });
    }
    Ok(BaseResolution::Unavailable { reason: "无法确定仓库默认分支，请选择基点。".into(), candidates: locals })
}

/// The saved default base. One that no longer resolves (a deleted branch, a
/// remote that was never fetched) is reported with the branches to choose from;
/// it never falls back to the remote trunk behind the user's back.
fn configured_base(git: &Path, directory: &Path, reference: &str) -> Result<BaseResolution, String> {
    if rev_parse_commit(git, directory, reference)?.is_some() {
        return resolve_tracking(git, directory, reference, None);
    }
    let mut candidates = tracking_branches(git, directory)?;
    if candidates.is_empty() {
        candidates = git_lines(git, directory, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
    }
    Ok(BaseResolution::Unavailable {
        reason: format!("设置中的默认基点 {reference} 不存在或无法解析为提交，请在设置中修改，或选择一个基点。"),
        candidates,
    })
}

fn resolve_tracking(
    git: &Path,
    directory: &Path,
    reference: &str,
    degraded: Option<String>,
) -> Result<BaseResolution, String> {
    let Some(commit) = rev_parse_commit(git, directory, reference)? else {
        return Ok(BaseResolution::Unavailable {
            reason: format!("基点 {reference} 不存在或无法解析为提交。"),
            candidates: Vec::new(),
        });
    };
    // A local branch may contain a slash; only a real remote-tracking ref has a
    // remote, so the split is verified against refs/remotes like the explicit ref.
    let (remote, branch) = split_remote(git, directory, reference)?;
    Ok(BaseResolution::Resolved { reference: reference.to_owned(), commit, remote, branch, degraded })
}

fn remote_head(git: &Path, directory: &Path, remote: &str) -> Result<Option<String>, String> {
    let probe = format!("refs/remotes/{remote}/HEAD");
    let output = git_output(git, directory, &["symbolic-ref", "--quiet", "--short", &probe])?;
    if !output.status.success() {
        return Ok(None);
    }
    let reference = output.stdout.trim();
    Ok((!reference.is_empty()).then(|| reference.to_owned()))
}

fn tracking_branches(git: &Path, directory: &Path) -> Result<Vec<String>, String> {
    // Check the full refname: `%(refname:short)` shortens `refs/remotes/origin/HEAD`
    // to `origin`, which would otherwise look like a remote-tracking branch.
    Ok(git_lines(git, directory, &["for-each-ref", "--format=%(refname)%09%(refname:short)", "refs/remotes"])?
        .into_iter()
        .filter_map(|line| {
            let (full, short) = line.split_once('\t')?;
            (!full.ends_with("/HEAD") && !short.is_empty()).then(|| short.to_owned())
        })
        .collect())
}

fn fill_preview_candidates(git: &Path, directory: &Path, preview: &mut WorktreeBasePreview) {
    if !preview.candidates.is_empty() {
        return;
    }
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    if preview.available {
        if let Some(reference) = preview.reference.as_deref() {
            if seen.insert(reference.to_owned()) {
                candidates.push(reference.to_owned());
            }
        }
    }
    for name in tracking_branches(git, directory).unwrap_or_default() {
        if seen.insert(name.clone()) {
            candidates.push(name);
        }
    }
    for name in git_lines(git, directory, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]).unwrap_or_default() {
        if seen.insert(name.clone()) {
            candidates.push(name);
        }
    }
    preview.candidates = candidates;
}

/// The remote and branch of an explicit ref, but only when it really is a
/// remote-tracking branch; a local branch with a slash keeps no remote.
fn split_remote(git: &Path, directory: &Path, reference: &str) -> Result<(Option<String>, Option<String>), String> {
    let Some((remote, branch)) = reference.split_once('/') else {
        return Ok((None, None));
    };
    if remote.is_empty() || branch.is_empty() {
        return Ok((None, None));
    }
    let probe = format!("refs/remotes/{reference}");
    let output = git_output(git, directory, &["show-ref", "--verify", "--quiet", &probe])?;
    Ok(if output.status.success() {
        (Some(remote.to_owned()), Some(branch.to_owned()))
    } else {
        (None, None)
    })
}

fn git_lines(git: &Path, directory: &Path, args: &[&str]) -> Result<Vec<String>, String> {
    let output = git_output(git, directory, args)?;
    if !output.status.success() {
        return Err(command_failure("Git 无法读取仓库信息", &output.stderr, &output.stdout));
    }
    Ok(output.stdout.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect())
}

fn rev_parse_commit(git: &Path, directory: &Path, reference: &str) -> Result<Option<String>, String> {
    let probe = format!("{reference}^{{commit}}");
    let output = git_output(git, directory, &["rev-parse", "--verify", "--quiet", &probe])?;
    if !output.status.success() {
        return Ok(None);
    }
    let commit = output.stdout.trim();
    Ok(is_commit_oid(commit).then(|| commit.to_owned()))
}

fn is_commit_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn base_unavailable_message(reason: &str, candidates: &[String]) -> String {
    if candidates.is_empty() {
        return reason.to_owned();
    }
    format!("{reason}
可选基点：{}", candidates.join("、"))
}

/// Remove a directory this call created. Never touches the main checkout.
fn discard_incomplete(git: &Path, source: &Path, path: &Path, main: &Path) {
    if path == main || path.parent() != main.parent() {
        return;
    }
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    if let Ok(text) = crate::launch::terminal_path(path) {
        let _ = git_output(git, source, &["worktree", "remove", "--force", &text]);
    }
    if path.exists() && path != main {
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                let _ = std::fs::remove_dir_all(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> (tempfile::TempDir, Database) {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        (temp, db)
    }

    fn run_git(cwd: &Path, args: &[&str]) -> bool {
        let Some(git) = find_git() else {
            return false;
        };
        let mut command = Command::new(git);
        crate::process_environment::apply(&mut command);
        command
            .arg("-C")
            .arg(cwd)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn init_repo(parent: &Path, name: &str) -> Option<PathBuf> {
        let main = parent.join(name);
        std::fs::create_dir_all(&main).unwrap();
        if !run_git(&main, &["init", "-q", "-b", "main"]) {
            return None;
        }
        assert!(run_git(&main, &["config", "user.email", "t@example.com"]));
        assert!(run_git(&main, &["config", "user.name", "Test"]));
        assert!(run_git(&main, &["config", "core.autocrlf", "false"]));
        Some(main)
    }

    #[test]
    fn two_new_sessions_get_different_branches_without_touching_uncommitted_files() {
        let (temp, db) = database();
        let Some(main) = init_repo(temp.path(), "shop") else {
            eprintln!("git unavailable; skipping worktree creation test");
            return;
        };
        std::fs::write(main.join("tracked.txt"), "committed\n").unwrap();
        assert!(run_git(&main, &["add", "tracked.txt"]));
        assert!(run_git(&main, &["commit", "-q", "-m", "root"]));
        std::fs::write(main.join("tracked.txt"), "dirty\n").unwrap();
        std::fs::write(main.join("secret.txt"), "do-not-copy\n").unwrap();
        let first = prepare_worktree(&db, &main, Some("feat: hello?\nignored")).unwrap().expect("first worktree");
        let second = prepare_worktree(&db, &main, Some("feat: hello?")).unwrap().expect("second worktree");
        assert_ne!(first.directory, second.directory);
        assert_ne!(first.directory, main);
        assert_ne!(second.directory, main);
        assert_eq!(first.branch, "feat-hello");
        assert_eq!(second.branch, "feat-hello-2");
        assert_eq!(crate::git_context::read(&first.directory).and_then(|context| context.branch).as_deref(), Some("feat-hello"));
        assert_eq!(crate::git_context::read(&second.directory).and_then(|context| context.branch).as_deref(), Some("feat-hello-2"));
        assert_eq!(std::fs::read(main.join("tracked.txt")).unwrap(), b"dirty\n");
        assert_eq!(std::fs::read(main.join("secret.txt")).unwrap(), b"do-not-copy\n");
        assert!(!first.directory.join("secret.txt").exists());
        let records = recorded_worktrees(&db).unwrap();
        let canonical_main = main.canonicalize().unwrap();
        assert_eq!(records.len(), 2);
        assert!(records.iter().any(|row| row.branch == "feat-hello" && Path::new(&row.worktree_path) == first.directory));
        assert!(records.iter().all(|row| Path::new(&row.main_checkout) == canonical_main));
        let fallback = prepare_worktree(&db, &main, None).unwrap().expect("fallback name");
        assert_eq!(fallback.branch, "shop");
        assert!(fallback.directory.file_name().unwrap().to_string_lossy().contains("shop"));
        assert!(recorded_worktrees(&db).unwrap().iter().all(|row| row.environment == "unprepared"));
    }

    fn git_text(cwd: &Path, args: &[&str]) -> String {
        let Some(git) = find_git() else { return String::new(); };
        let output = Command::new(git)
            .arg("-C")
            .arg(cwd)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .output();
        output.map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned()).unwrap_or_default()
    }

    #[test]
    fn cleanup_refuses_a_reappeared_directory_or_a_replaced_record_even_after_confirmation() {
        let (temp, db) = database();
        let main = temp.path().join("main");
        let path = temp.path().join("review");
        std::fs::create_dir(&main).unwrap();
        std::fs::create_dir(&path).unwrap();
        record(&db, &main, &path, "review").unwrap();
        let row = find_ledger(&db, &path).unwrap();
        let restored = CleanupTarget { main_checkout: row.main_checkout.clone(), branch: row.branch.clone(), missing: true };
        let changed = CleanupTarget { main_checkout: row.main_checkout.clone(), branch: "other".into(), missing: false };
        let replaced = CleanupTarget { main_checkout: "elsewhere".into(), branch: row.branch, missing: false };
        let file = path.join("important.txt");
        std::fs::write(&file, "intact").unwrap();
        for target in [restored, changed, replaced] {
            let refusal = cleanup_worktree_with_sessions(&db, &path, true, Some(&target), &[]).unwrap_err();
            assert!(refusal.contains("已变化"), "{refusal}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "intact");
            assert_eq!(recorded_worktrees(&db).unwrap().len(), 1);
        }
    }

    #[test]
    fn cleanup_removes_only_a_ledger_worktree_and_keeps_merged_commits() {
        let (temp, db) = database();
        let Some(main) = init_repo(temp.path(), "shop") else {
            eprintln!("git unavailable; skipping cleanup test");
            return;
        };
        std::fs::write(main.join("tracked.txt"), "committed\n").unwrap();
        assert!(run_git(&main, &["add", "tracked.txt"]));
        assert!(run_git(&main, &["commit", "-q", "-m", "root"]));
        let created = prepare_worktree(&db, &main, Some("task")).unwrap().expect("worktree");
        std::fs::write(created.directory.join("note.txt"), "note\n").unwrap();
        assert!(run_git(&created.directory, &["add", "note.txt"]));
        assert!(run_git(&created.directory, &["commit", "-q", "-m", "note"]));
        let hash = git_text(&created.directory, &["rev-parse", "HEAD"]);
        assert!(!hash.is_empty());
        let external = temp.path().join("external-wt");
        assert!(run_git(&main, &["worktree", "add", "--quiet", "-b", "external", external.to_str().unwrap(), "HEAD"]));
        let refused_main = cleanup_worktree(&db, &main, true, None).unwrap_err();
        assert!(refused_main.contains("不是 Cliora 创建的工作树"), "{refused_main}");
        assert!(main.is_dir());
        let refused_external = cleanup_worktree(&db, &external, true, None).unwrap_err();
        assert!(refused_external.contains("不是 Cliora 创建的工作树"), "{refused_external}");
        assert!(external.is_dir());
        assert!(run_git(&main, &["merge", "--ff-only", "task"]));
        let removed = cleanup_worktree(&db, &created.directory, false, None).unwrap();
        assert!(removed.removed);
        assert!(!removed.needs_confirmation);
        assert!(!created.directory.exists());
        assert!(main.is_dir());
        assert!(external.is_dir());
        assert!(git_text(&main, &["merge-base", "--is-ancestor", &hash, "HEAD"]).is_empty());
        assert!(run_git(&main, &["merge-base", "--is-ancestor", &hash, "HEAD"]));
        assert!(recorded_worktrees(&db).unwrap().is_empty());
    }

    #[test]
    fn long_cjk_prompt_and_deep_repo_stay_within_git_dir_path_budget() {
        let (temp, db) = database();
        let nested = temp.path().join("workspace").join("team-projects");
        std::fs::create_dir_all(&nested).unwrap();
        let Some(main) = init_repo(&nested, "Billow") else {
            eprintln!("git unavailable; skipping long CJK worktree test");
            return;
        };
        std::fs::write(main.join("README.md"), "init\n").unwrap();
        assert!(run_git(&main, &["add", "README.md"]));
        assert!(run_git(&main, &["commit", "-q", "-m", "root"]));

        let long_cjk_prompt = "站在使用用户的角度，尽你所能的重做 ui/ux。需要现代化，高颜值，实用，允许大规模变更；现在首页跟代理组太丑了 其他页面也看看 最近减法过头了";
        let created = prepare_worktree(&db, &main, Some(long_cjk_prompt))
            .expect("long CJK task prompt must not trigger Git '$GIT_DIR' too big")
            .expect("worktree created");

        assert!(created.directory.is_dir());
        assert!(created.branch.len() <= MAX_AUTO_BRANCH_BYTES, "branch utf8 bytes={}", created.branch.len());
        let dir_name = created.directory.file_name().unwrap().to_string_lossy();
        assert!(dir_name.len() <= MAX_WORKTREE_DIR_BYTES, "dir utf8 bytes={}", dir_name.len());

        // Explicit slash branch + long CJK name also creates a flat, bounded sibling directory.
        let explicit = prepare_worktree_with(
            &db,
            &main,
            None,
            &PrepareOptions {
                base: WorktreeBase::Head,
                branch: Some("feat/超长自定义中文分支名测试工作树路径不会超过系统上限不会触发报错"),
                require_repository: true,
            },
            &mut |_| {},
        )
        .expect("explicit long CJK branch with slash must succeed")
        .expect("explicit worktree created");
        assert!(explicit.directory.is_dir());
        assert_eq!(explicit.directory.parent(), main.canonicalize().unwrap().parent());
    }

}
