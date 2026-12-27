//! Read-only Git status shared by Twiglane review and the worktree menu.
//!
//! Every read runs Git with an argument array, no shell, no network and no
//! optional lock, and drains stdout under one output bound. A failure comes back
//! as a stable reason so callers can show "unknown" instead of a fabricated zero.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, LazyLock, Mutex, OnceLock};

use serde::Serialize;

use crate::database::Database;

/// Git output bound. Larger output is unknown, never a truncated count.
const MAX_GIT_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

/// Windows CREATE_NO_WINDOW: a background Git read must not open a console.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Bounded status of one checkout: branch, HEAD and the number of changed files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WorktreeSnapshot {
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub files: u64,
}

type SnapshotResult = Result<WorktreeSnapshot, &'static str>;

/// Share concurrent reads of one checkout, without retaining a stale status.
/// The limit also covers scans left running by a closed/reopened menu.
#[derive(Default)]
struct SnapshotReads {
    pending: Mutex<HashMap<PathBuf, Arc<OnceLock<SnapshotResult>>>>,
    running: Mutex<usize>,
    available: Condvar,
}

impl SnapshotReads {
    fn read(&self, key: PathBuf, scan: impl FnOnce() -> SnapshotResult) -> SnapshotResult {
        let entry = self.pending.lock().map_err(|_| "read_failed")?
            .entry(key.clone()).or_default().clone();
        let result = entry.get_or_init(|| {
            let mut running = self.running.lock().map_err(|_| "read_failed")?;
            while *running >= 3 {
                running = self.available.wait(running).map_err(|_| "read_failed")?;
            }
            *running += 1;
            drop(running);
            let _permit = ScanPermit(self);
            scan()
        }).clone();
        if let Ok(mut pending) = self.pending.lock() {
            if pending.get(&key).is_some_and(|current| Arc::ptr_eq(current, &entry)) {
                pending.remove(&key);
            }
        }
        result
    }
}

struct ScanPermit<'a>(&'a SnapshotReads);
impl Drop for ScanPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.0.running.lock() {
            *running -= 1;
            self.0.available.notify_one();
        }
    }
}

static SNAPSHOT_READS: LazyLock<SnapshotReads> = LazyLock::new(SnapshotReads::default);

/// One worktree as the bottom menu shows it: ledger environment plus real Git
/// status. `state` is `unknown` (and every count `None`) when nothing could be read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMenuStatus {
    pub worktree_path: Option<String>,
    /// Whether Cliora's ledger created this worktree.
    pub managed: bool,
    /// Ledger environment (`prepared`/`unprepared`); `None` when unmanaged.
    pub environment: Option<String>,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub uncommitted_files: Option<u64>,
    pub state: &'static str,
    pub reason: Option<String>,
}

pub(crate) fn find_git() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["git.exe", "git.cmd", "git"] } else { &["git"] };
    crate::process_environment::directories()
        .into_iter()
        .find_map(|directory| names.iter().map(|name| directory.join(name)).find(|path| path.is_file()))
}

/// The directory handed to `git -C`. Git for Windows cannot open the verbatim
/// form (`\\?\E:\…`) that canonicalization yields, and would report the
/// directory as not being a repository; the ordinary drive/UNC form names the
/// same directory.
pub(crate) fn git_directory(cwd: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Ok(plain) = crate::launch::terminal_path(cwd) {
        return PathBuf::from(plain);
    }
    cwd.to_path_buf()
}

/// Git command for reads: the inherited PATH, and no console window on Windows.
fn git_command(git: PathBuf) -> Command {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    let mut command = Command::new(git);
    crate::process_environment::apply(&mut command);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW); // CREATE_NO_WINDOW
    command
}

/// Run Git with an argument array, never through a shell and never over the network.
pub(crate) fn run_git(cwd: &Path, args: &[&str]) -> Result<(bool, String), &'static str> {
    let mut out = Vec::new();
    let ok = stream_git(cwd, args, |chunk| {
        out.extend_from_slice(chunk);
        Ok(())
    })?;
    Ok((ok, String::from_utf8_lossy(&out).into_owned()))
}

/// Hash files as blobs (`git hash-object --stdin-paths`) without writing any
/// object into the repository. Paths are relative to `cwd`; one id per path.
pub(crate) fn hash_paths(cwd: &Path, paths: &[String]) -> Result<Vec<String>, &'static str> {
    use std::io::Write;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let git = find_git().ok_or("git_missing")?;
    let mut child = git_command(git)
        .arg("-C")
        .arg(git_directory(cwd))
        .args(["hash-object", "--stdin-paths"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "git_missing")?;
    let mut input = String::new();
    for path in paths {
        if path.contains('\n') {
            let _ = child.kill();
            let _ = child.wait();
            return Err("read_failed");
        }
        input.push_str(path);
        input.push('\n');
    }
    let mut stdin = child.stdin.take().ok_or("read_failed")?;
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    let output = child.wait_with_output().map_err(|_| "read_failed")?;
    let _ = writer.join();
    if !output.status.success() {
        return Err("read_failed");
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let ids: Vec<String> = text.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect();
    if ids.len() != paths.len() {
        return Err("read_failed");
    }
    Ok(ids)
}

/// Drain stdout without retaining file paths; every consumer shares the same bound.
fn stream_git(
    cwd: &Path,
    args: &[&str],
    mut consume: impl FnMut(&[u8]) -> Result<(), &'static str>,
) -> Result<bool, &'static str> {
    let git = find_git().ok_or("git_missing")?;
    let mut child = git_command(git)
        .arg("-C")
        .arg(git_directory(cwd))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        // A read takes no lock and lets no global configuration change the result.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "git_missing")?;
    let mut bytes = 0;
    if let Some(mut stdout) = child.stdout.take() {
        let mut chunk = [0u8; 8192];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => {
                    bytes += read;
                    if bytes > MAX_GIT_OUTPUT_BYTES {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err("output_too_large");
                    }
                    if let Err(reason) = consume(&chunk[..read]) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(reason);
                    }
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("read_failed");
                }
            }
        }
    }
    let status = child.wait().map_err(|_| "read_failed")?;
    Ok(status.success())
}

/// Full object id: exactly 40 lowercase hex characters.
pub(crate) fn is_oid(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Read branch, HEAD and the full uncommitted file count of one checkout.
/// Runs from any directory inside the worktree; the count is repository-wide.
pub(crate) fn read(directory: &Path) -> Result<WorktreeSnapshot, &'static str> {
    let key = directory.canonicalize().unwrap_or_else(|_| directory.to_path_buf());
    SNAPSHOT_READS.read(key, || read_uncached(directory))
}

fn read_uncached(directory: &Path) -> SnapshotResult {
    let mut summary = StatusSummary::default();
    let ok = stream_git(
        directory,
        &["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=all"],
        |chunk| summary.push(chunk),
    )?;
    if !ok {
        return Err("read_failed");
    }
    summary.finish()?;
    Ok(WorktreeSnapshot { branch: summary.branch, head_oid: summary.head_oid, files: summary.files })
}

/// Menu status for one worktree path: the ledger says whether Cliora created it
/// and how its environment prepared; Git says what is uncommitted. A read failure
/// stays `unknown` with a reason and no zero count.
pub fn menu_status(db: &Database, directory: &Path) -> Result<WorktreeMenuStatus, String> {
    let record = crate::git_worktree::ledger_entry(db, directory)?;
    let path = crate::launch::terminal_path(directory).ok();
    let managed = record.is_some();
    let environment = record.map(|row| row.environment);
    match read(directory) {
        Ok(snapshot) => Ok(WorktreeMenuStatus {
            worktree_path: path,
            managed,
            environment,
            branch: snapshot.branch,
            head_oid: snapshot.head_oid,
            uncommitted_files: Some(snapshot.files),
            state: "ready",
            reason: None,
        }),
        Err(reason) => Ok(WorktreeMenuStatus {
            worktree_path: path,
            managed,
            environment,
            branch: None,
            head_oid: None,
            uncommitted_files: None,
            state: "unknown",
            reason: Some(reason.into()),
        }),
    }
}

/// Porcelain v2 carries HEAD and branch in the same snapshot as the count.
/// Only headers are retained (at most 4 KiB); file records are counted and discarded.
/// Without -z, Git quotes embedded newlines in paths, including rename paths.
#[derive(Default)]
struct StatusSummary {
    branch: Option<String>,
    head_oid: Option<String>,
    files: u64,
    first: Option<u8>,
    header: Vec<u8>,
    saw_branch: bool,
    saw_head: bool,
}

impl StatusSummary {
    fn push(&mut self, chunk: &[u8]) -> Result<(), &'static str> {
        for &byte in chunk {
            if byte == b'\n' {
                self.finish_line()?;
                continue;
            }
            let first = *self.first.get_or_insert(byte);
            if first == b'#' {
                if self.header.len() == 4096 {
                    return Err("output_too_large");
                }
                self.header.push(byte);
            }
        }
        Ok(())
    }

    fn finish_line(&mut self) -> Result<(), &'static str> {
        match self.first.take() {
            Some(b'#') => {
                let header = std::str::from_utf8(&self.header).map_err(|_| "read_failed")?.trim_end();
                if let Some(oid) = header.strip_prefix("# branch.oid ") {
                    let sha256 = oid.len() == 64 && oid.bytes().all(|byte| byte.is_ascii_hexdigit());
                    if oid != "(initial)" && !is_oid(oid) && !sha256 {
                        return Err("read_failed");
                    }
                    // The review protocol accepts SHA-1 only; preserve the previous
                    // unknown HEAD for SHA-256 without losing branch/file status.
                    self.head_oid = is_oid(oid).then(|| oid.to_owned());
                    self.saw_head = true;
                } else if let Some(branch) = header.strip_prefix("# branch.head ") {
                    if branch.is_empty() {
                        return Err("read_failed");
                    }
                    self.branch = (branch != "(detached)").then(|| branch.to_owned());
                    self.saw_branch = true;
                }
                self.header.clear();
            }
            Some(b'1' | b'2' | b'u' | b'?') => self.files += 1,
            None => {}
            _ => return Err("read_failed"),
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), &'static str> {
        self.finish_line()?;
        if !self.saw_head || !self.saw_branch {
            return Err("read_failed");
        }
        Ok(())
    }
}

