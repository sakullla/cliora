//! Project files offered to `@` references in the composer.
//!
//! Only paths inside the session directory are returned, relative to it and
//! with `/` separators. A Git worktree is listed with `git ls-files`
//! (tracked and untracked, ignore rules applied) under a short deadline;
//! anything else — or a Git that fails or runs too long — is walked with a
//! bound, skipping heavy directories. Symbolic links and junctions are never
//! followed or listed, so no listed path leads outside the directory. The list
//! is cached briefly per session; the query filters it.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::{guard, Session};

/// The most paths one index holds.
pub const MAX_INDEXED: usize = 20_000;
/// How long an index is reused.
pub const CACHE_TTL: Duration = Duration::from_secs(30);
/// How long `git ls-files` may run.
pub const GIT_DEADLINE: Duration = Duration::from_secs(3);
/// The most paths one answer returns.
pub const MAX_LIMIT: usize = 500;
/// Directories a walk never enters.
pub const SKIPPED_DIRECTORIES: &[&str] = &[".git", "node_modules", "target", "dist"];
/// The most bytes read from `git ls-files`.
const MAX_GIT_OUTPUT: usize = 16 * 1024 * 1024;
/// How long a pre-session directory index stays cached for launcher `@` queries.
const DIRECTORY_CACHE_TTL: Duration = Duration::from_secs(10);
/// Maximum distinct local directories cached for launcher queries.
const MAX_CACHED_DIRECTORIES: usize = 8;

static DIRECTORY_CACHE: LazyLock<Mutex<HashMap<PathBuf, FileIndex>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// One answer to a file query.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpFileList {
    /// Relative paths inside the session directory, best matches first.
    pub files: Vec<String>,
    /// The directory holds more files than were indexed.
    pub truncated: bool,
    /// git or walk: how the index was built.
    pub source: &'static str,
}

/// A cached listing of one session directory.
pub(crate) struct FileIndex {
    built: Instant,
    files: Arc<Vec<String>>,
    truncated: bool,
    source: &'static str,
}

/// A relative path that stays inside the root: plain names only.
fn plain_relative(path: &str) -> bool {
    !path.is_empty()
        && Path::new(path).components().all(|component| matches!(component, Component::Normal(_)))
}

/// Whether a listed entry is a regular file and not a link of any kind.
fn regular(root: &Path, relative: &str) -> bool {
    std::fs::symlink_metadata(root.join(relative)).is_ok_and(|metadata| metadata.file_type().is_file())
}

/// `git ls-files` for the directory, or None when it is not a worktree, Git
/// is missing, fails or runs past the deadline.
fn git_files(root: &Path) -> Option<(Vec<String>, bool)> {
    let git = crate::git_status::find_git()?;
    let mut child = crate::background_process::command(git)
        .arg("-c")
        .arg("core.fsmonitor=false")
        .arg("-C")
        .arg(crate::git_status::git_directory(root))
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = (&mut stdout).take(MAX_GIT_OUTPUT as u64 + 1).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + GIT_DEADLINE;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                crate::background_process::terminate(&mut child);
                let _ = reader.join();
                return None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    if !status.success() {
        return None;
    }
    let mut truncated = bytes.len() > MAX_GIT_OUTPUT;
    let mut files = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in bytes.split(|byte| *byte == 0) {
        let Ok(path) = std::str::from_utf8(entry) else { continue };
        if !plain_relative(path) || !seen.insert(path) {
            continue;
        }
        if files.len() >= MAX_INDEXED {
            truncated = true;
            break;
        }
        // A tracked link, a submodule or a deleted file is not offered.
        if regular(root, path) {
            files.push(path.to_owned());
        }
    }
    Some((files, truncated))
}

/// A bounded breadth-first walk that never follows a link or a junction.
fn walk_files(root: &Path) -> (Vec<String>, bool) {
    let mut files = Vec::new();
    let mut visited = 0usize;
    let mut queue: VecDeque<PathBuf> = VecDeque::from([PathBuf::new()]);
    while let Some(relative) = queue.pop_front() {
        let Ok(entries) = std::fs::read_dir(root.join(&relative)) else { continue };
        let mut children: Vec<_> = entries.flatten().collect();
        children.sort_by_key(|entry| entry.file_name());
        for entry in children {
            visited += 1;
            if visited > MAX_INDEXED {
                return (files, true);
            }
            let Ok(kind) = entry.file_type() else { continue };
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let path = relative.join(name);
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if !SKIPPED_DIRECTORIES.contains(&name) {
                    queue.push_back(path);
                }
            } else if kind.is_file() {
                files.push(path.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    (files, false)
}

/// Build the index for a session directory.
pub(crate) fn build_index(directory: &Path) -> Result<FileIndex, String> {
    let root = crate::safe_fs::canonical_root(directory)?;
    let (files, truncated, source) = match git_files(&root) {
        Some((files, truncated)) => (files, truncated, "git"),
        None => {
            let (files, truncated) = walk_files(&root);
            (files, truncated, "walk")
        }
    };
    Ok(FileIndex { built: Instant::now(), files: Arc::new(files), truncated, source })
}

/// How well `path` matches `query`: lower is better, None is no match. A
/// match in the file name beats one in the directory, a contiguous match
/// beats a scattered one (letters in order).
fn rank(path: &str, query: &str) -> Option<u8> {
    let path = path.to_lowercase();
    let name = path.rsplit('/').next().unwrap_or(&path);
    if name.starts_with(query) {
        return Some(0);
    }
    if name.contains(query) {
        return Some(1);
    }
    if path.contains(query) {
        return Some(2);
    }
    let mut letters = path.chars();
    query.chars().all(|wanted| letters.any(|letter| letter == wanted)).then_some(3)
}

/// Every match of `query`, best first, in index order within each rank.
pub(crate) fn ranked<'a>(files: &'a [String], query: &str) -> Vec<&'a String> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return files.iter().collect();
    }
    let mut ranked: Vec<(u8, usize)> = files
        .iter()
        .enumerate()
        .filter_map(|(index, path)| rank(path, &query).map(|score| (score, index)))
        .collect();
    ranked.sort();
    ranked.into_iter().map(|(_, index)| &files[index]).collect()
}

fn filter_index_for_directory(
    directory: &Path,
    files: &[String],
    truncated: bool,
    source: &'static str,
    query: &str,
    limit: usize,
) -> AcpFileList {
    // Every path offered is checked once more through the shared
    // classification, exactly as an attachment of it would be: only a
    // regular file inside the directory (by its canonical target) is
    // returned. The index may be up to a cache period old.
    let base = std::path::PathBuf::from(crate::safe_fs::display(directory));
    let mut offered = Vec::with_capacity(limit);
    for path in ranked(files, query) {
        if offered.len() >= limit {
            break;
        }
        let requested = base.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));
        let inside = crate::safe_fs::resolve_target(directory, &requested, crate::safe_fs::Expect::File)
            .is_ok_and(|resolved| resolved.inside());
        if inside {
            offered.push(path.clone());
        }
    }
    AcpFileList { files: offered, truncated, source }
}

/// Safe directory-scoped file listing for pre-session launcher `@` mentions.
/// Validates the local directory via `safe_fs::resolve_local_target` (rejecting
/// relative paths, invalid syntax, missing/non-directory paths, and protected
/// Cliora directories) and excludes symlinks escaping the directory.
pub fn list_directory_files(directory: &Path, query: &str, limit: usize) -> Result<AcpFileList, String> {
    if directory.as_os_str().is_empty() {
        return Err("目录路径不能为空".into());
    }
    let limit = limit.clamp(1, MAX_LIMIT);
    let root = crate::safe_fs::resolve_local_target(directory, crate::safe_fs::Expect::Directory)?;
    let (files, truncated, source) = {
        let cache = DIRECTORY_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let fresh = cache
            .get(&root)
            .filter(|index| index.built.elapsed() < DIRECTORY_CACHE_TTL)
            .map(|index| (Arc::clone(&index.files), index.truncated, index.source));
        if let Some(hit) = fresh {
            hit
        } else {
            drop(cache);
            let built = build_index(&root)?;
            let snapshot = (Arc::clone(&built.files), built.truncated, built.source);
            let mut cache = DIRECTORY_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            cache.retain(|_, entry| entry.built.elapsed() < DIRECTORY_CACHE_TTL);
            if cache.len() >= MAX_CACHED_DIRECTORIES {
                if let Some(oldest) = cache
                    .iter()
                    .min_by_key(|(_, entry)| entry.built)
                    .map(|(key, _)| key.clone())
                {
                    cache.remove(&oldest);
                }
            }
            cache.insert(root.clone(), built);
            snapshot
        }
    };
    Ok(filter_index_for_directory(&root, &files, truncated, source, query, limit))
}

impl Session {
    /// Files inside the session directory that match `query`.
    pub(super) fn list_files(&self, query: &str, limit: usize) -> Result<AcpFileList, String> {
        let limit = limit.clamp(1, MAX_LIMIT);
        // An SSH target indexes its own directory: the walk, the paths and any
        // truncation are the target's answer, and a listing failure is the
        // target's error — never an empty local index standing in for it.
        if let Some(channel) = self.channel() {
            let (files, truncated) = channel.list_files(limit.saturating_mul(4).max(200))?;
            let offered: Vec<String> = ranked(&files, query).into_iter().take(limit).cloned().collect();
            return Ok(AcpFileList { files: offered, truncated, source: "walk" });
        }
        let (files, truncated, source) = {
            let mut cache = guard(&self.files);
            let fresh = cache.as_ref().is_some_and(|index| index.built.elapsed() < CACHE_TTL);
            if !fresh {
                *cache = Some(build_index(&self.directory)?);
            }
            let index = cache.as_ref().ok_or("无法读取项目文件")?;
            (Arc::clone(&index.files), index.truncated, index.source)
        };
        Ok(filter_index_for_directory(&self.directory, &files, truncated, source, query, limit))
    }
}

#[cfg(test)]
mod directory_tests {
    use super::*;

    #[test]
    fn list_directory_files_ranks_matches_and_excludes_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/utils")).unwrap();
        std::fs::write(dir.path().join("README.md"), "# demo\n").unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(dir.path().join("src/utils/format.rs"), "pub fn fmt() {}\n").unwrap();

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            let secret = outside.path().join("secret.txt");
            std::fs::write(&secret, "secret").unwrap();
            std::os::unix::fs::symlink(&secret, dir.path().join("escape.txt")).unwrap();
        }

        let all = list_directory_files(dir.path(), "", 50).unwrap();
        assert!(all.files.contains(&"README.md".to_string()));
        assert!(all.files.contains(&"src/main.rs".to_string()));
        assert!(all.files.contains(&"src/utils/format.rs".to_string()));
        #[cfg(unix)]
        assert!(!all.files.contains(&"escape.txt".to_string()));

        let queried = list_directory_files(dir.path(), "main", 50).unwrap();
        assert_eq!(queried.files.first().map(String::as_str), Some("src/main.rs"));

        assert!(list_directory_files(&dir.path().join("missing"), "", 10).is_err());
        assert!(list_directory_files(&dir.path().join("README.md"), "", 10).is_err());
    }

    #[test]
    fn list_directory_files_rejects_protected_and_relative_paths() {
        assert!(list_directory_files(Path::new("relative/dir"), "", 10).is_err());
        assert!(list_directory_files(Path::new("."), "", 10).is_err());

        let protected = tempfile::tempdir().unwrap();
        std::fs::write(protected.path().join("secret.txt"), "top-secret\n").unwrap();
        crate::safe_fs::protect(protected.path());

        let err = list_directory_files(protected.path(), "", 10).unwrap_err();
        assert!(err.contains("Cliora"), "expected protected directory refusal, got: {err}");

        let nested = protected.path().join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(list_directory_files(&nested, "", 10).is_err());

        #[cfg(unix)]
        {
            let holder = tempfile::tempdir().unwrap();
            let link = holder.path().join("link-to-protected");
            std::os::unix::fs::symlink(protected.path(), &link).unwrap();
            assert!(list_directory_files(&link, "", 10).is_err());
        }
    }
}
