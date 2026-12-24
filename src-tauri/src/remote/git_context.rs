//! Branch hint for a remote session directory.
//!
//! The local hint (`crate::git_context`) reads `.git` metadata directly; the remote one
//! reads the same few small files through the persistent agent channel
//! (`fs.bundle_read`), so it costs one or two RPCs, never starts `git` on the host and
//! works on any agent version that has bundle reads. Anything unexpected yields `None`
//! and the hint stays hidden, exactly like the local one.

use super::{agent_call, BundleReadResponse, RemoteError, RemoteTarget};
use crate::git_context::{parse_head, GitContext};

/// How far up from the session directory a repository root is searched (as locally).
const MAX_DEPTH: usize = 48;
/// `HEAD`, `commondir` and `.git` pointer files are a line long.
const MAX_POINTER_BYTES: usize = 4096;

/// The branch (or detached commit), linked worktree and repository name of the
/// remote `directory`. `Ok(None)` outside a repository; `Err` when the host could not
/// be read, so a caller keeps the last hint instead of hiding it on a hiccup.
pub fn read(target: &RemoteTarget, directory: &str) -> Result<Option<GitContext>, RemoteError> {
    resolve(directory, |paths| read_files(target, paths))
}

/// One bundle read of small text files; `None` for each file that is missing,
/// not a regular file or too large.
fn read_files(target: &RemoteTarget, paths: &[String]) -> Result<Vec<Option<String>>, RemoteError> {
    let files: Vec<_> = paths
        .iter()
        .enumerate()
        .map(|(index, path)| serde_json::json!({ "key": index.to_string(), "path": path, "maxBytes": MAX_POINTER_BYTES }))
        .collect();
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({ "files": files, "maxTotalBytes": MAX_POINTER_BYTES * paths.len().max(1) }),
        &[],
    )?;
    let bundle: BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程 Git 信息读取响应无法解析".into()))?;
    let mut out = vec![None; paths.len()];
    for entry in bundle.files {
        let Ok(index) = entry.key.parse::<usize>() else { continue };
        if index >= out.len() || entry.status != "ok" {
            continue;
        }
        let Some(end) = entry.byte_offset.checked_add(entry.byte_len).filter(|end| *end <= response.binary.len()) else {
            continue;
        };
        out[index] = std::str::from_utf8(&response.binary[entry.byte_offset..end])
            .ok()
            .map(|text| text.lines().next().unwrap_or_default().to_owned());
    }
    Ok(out)
}

/// The lookup itself, over any batch reader: the first batch asks every ancestor for
/// `.git/HEAD` (a main checkout) and `.git` (a pointer file of a linked worktree or a
/// submodule); a pointer costs a second batch for its `HEAD` and `commondir`.
pub(crate) fn resolve<F>(directory: &str, mut read: F) -> Result<Option<GitContext>, RemoteError>
where
    F: FnMut(&[String]) -> Result<Vec<Option<String>>, RemoteError>,
{
    let style = PathStyle::of(directory);
    let ancestors = style.ancestors(directory);
    if ancestors.is_empty() {
        return Ok(None);
    }
    let mut paths = Vec::with_capacity(ancestors.len() * 2);
    for ancestor in &ancestors {
        let dot_git = style.join(ancestor, ".git");
        paths.push(style.join(&dot_git, "HEAD"));
        paths.push(dot_git);
    }
    let found = read(&paths)?;
    for (index, ancestor) in ancestors.iter().enumerate() {
        if let Some(head) = found.get(index * 2).and_then(Option::as_ref) {
            // A `.git` directory: the main checkout.
            let Some((branch, commit)) = parse_head(head) else { return Ok(None) };
            return Ok(Some(GitContext { branch, commit, worktree: None, repository: style.name(ancestor), main_checkout: None }));
        }
        let Some(pointer) = found.get(index * 2 + 1).and_then(Option::as_ref) else { continue };
        let Some(target) = pointer.strip_prefix("gitdir:").map(str::trim).filter(|target| !target.is_empty()) else {
            return Ok(None);
        };
        let git_dir = style.normalize(&style.absolute(ancestor, target));
        let parent = style.parent(&git_dir);
        // Linked worktrees live in <common>/worktrees/<name>; submodules point into
        // <common>/modules/<name>.
        let linked = parent.as_deref().and_then(|parent| style.name(parent)).is_some_and(|name| name == "worktrees");
        let second = read(&[style.join(&git_dir, "HEAD"), style.join(&git_dir, "commondir")])?;
        let Some((branch, commit)) = second.first().and_then(Option::as_ref).and_then(|head| parse_head(head)) else {
            return Ok(None);
        };
        let (worktree, repository) = if linked {
            let common = second
                .get(1)
                .and_then(Option::as_ref)
                .map(|pointer| style.normalize(&style.absolute(&git_dir, pointer.trim())));
            let main_root = common.and_then(|common| style.parent(&common));
            (style.name(&git_dir), main_root.and_then(|root| style.name(&root)))
        } else {
            (None, style.name(ancestor))
        };
        return Ok(Some(GitContext { branch, commit, worktree, repository, main_checkout: None }));
    }
    Ok(None)
}

/// Remote paths are text in the host's own syntax, never a local `Path`.
#[derive(Clone, Copy)]
enum PathStyle {
    Posix,
    Windows,
}

impl PathStyle {
    fn of(path: &str) -> Self {
        if super::is_windows_drive_path(path) || path.starts_with("\\\\") { Self::Windows } else { Self::Posix }
    }

    fn separator(self) -> char {
        match self {
            Self::Posix => '/',
            Self::Windows => '\\',
        }
    }

    fn is_separator(self, c: char) -> bool {
        match self {
            Self::Posix => c == '/',
            Self::Windows => c == '/' || c == '\\',
        }
    }

    /// The root prefix kept by every ancestor (`/`, `C:\` or `\\server\share\`) and the
    /// path's segments below it. A path without a root has an empty one.
    fn components(self, path: &str) -> (String, Vec<String>) {
        let segments = |rest: &str| -> Vec<String> {
            rest.split(|c| self.is_separator(c)).filter(|part| !part.is_empty()).map(str::to_owned).collect()
        };
        match self {
            Self::Posix => (if path.starts_with('/') { "/".into() } else { String::new() }, segments(path)),
            Self::Windows => {
                if let Some(unc) = path.strip_prefix("\\\\") {
                    // The server and the share belong to the root.
                    let parts = segments(unc);
                    let split = parts.len().min(2);
                    (format!("\\\\{}\\", parts[..split].join("\\")), parts[split..].to_vec())
                } else if path.len() >= 2 && path.as_bytes()[0].is_ascii_alphabetic() && path.as_bytes()[1] == b':' {
                    (format!("{}\\", &path[..2]), segments(&path[2..]))
                } else {
                    (String::new(), segments(path))
                }
            }
        }
    }

    fn build(self, root: &str, parts: &[String]) -> String {
        let sep = self.separator().to_string();
        format!("{root}{}", parts.join(&sep))
    }

    /// The directory itself first, then each parent up to the root, at most `MAX_DEPTH`.
    fn ancestors(self, path: &str) -> Vec<String> {
        let (root, parts) = self.components(path.trim());
        if root.is_empty() {
            // A relative path cannot be located on the host.
            return Vec::new();
        }
        (0..=parts.len()).rev().take(MAX_DEPTH).map(|len| self.build(&root, &parts[..len])).collect()
    }

    fn join(self, base: &str, name: &str) -> String {
        if base.ends_with(|c| self.is_separator(c)) { format!("{base}{name}") } else { format!("{base}{}{name}", self.separator()) }
    }

    fn is_absolute(self, path: &str) -> bool {
        match self {
            Self::Posix => path.starts_with('/'),
            Self::Windows => super::is_windows_drive_path(path) || path.starts_with("\\\\"),
        }
    }

    fn absolute(self, base: &str, target: &str) -> String {
        if self.is_absolute(target) { target.to_owned() } else { self.join(base, target) }
    }

    /// Resolve `.`/`..` lexically; `commondir` is usually `../..`.
    fn normalize(self, path: &str) -> String {
        let (root, parts) = self.components(path);
        let mut out: Vec<String> = Vec::with_capacity(parts.len());
        for part in parts {
            match part.as_str() {
                "." => {}
                ".." => { out.pop(); }
                _ => out.push(part),
            }
        }
        self.build(&root, &out)
    }

    fn parent(self, path: &str) -> Option<String> {
        let (root, parts) = self.components(path);
        if parts.is_empty() {
            return None;
        }
        Some(self.build(&root, &parts[..parts.len() - 1]))
    }

    fn name(self, path: &str) -> Option<String> {
        let (_, parts) = self.components(path);
        parts.last().cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn reader(files: &[(&str, &str)]) -> impl FnMut(&[String]) -> Result<Vec<Option<String>>, RemoteError> {
        let files: HashMap<String, String> = files.iter().map(|(path, text)| (path.to_string(), text.to_string())).collect();
        move |paths: &[String]| Ok(paths.iter().map(|path| files.get(path).cloned()).collect())
    }

    #[test]
    fn main_checkout_found_from_a_nested_directory() {
        let context = resolve("/srv/project/Shione/src/app", reader(&[("/srv/project/Shione/.git/HEAD", "ref: refs/heads/feature/ui")]))
            .unwrap()
            .unwrap();
        assert_eq!(context.branch.as_deref(), Some("feature/ui"));
        assert_eq!(context.repository.as_deref(), Some("Shione"));
        assert_eq!(context.worktree, None);
    }

    #[test]
    fn detached_head_reports_a_short_commit() {
        let context = resolve("/repo", reader(&[("/repo/.git/HEAD", "0123456789abcdef0123456789abcdef01234567")])).unwrap().unwrap();
        assert_eq!(context.branch, None);
        assert_eq!(context.commit.as_deref(), Some("0123456"));
    }

    #[test]
    fn linked_worktree_follows_its_pointer_and_names_the_main_checkout() {
        let context = resolve(
            "/work/trees/task-1",
            reader(&[
                ("/work/trees/task-1/.git", "gitdir: /work/main/.git/worktrees/task-1"),
                ("/work/main/.git/worktrees/task-1/HEAD", "ref: refs/heads/task-1"),
                ("/work/main/.git/worktrees/task-1/commondir", "../.."),
            ]),
        )
        .unwrap()
        .unwrap();
        assert_eq!(context.branch.as_deref(), Some("task-1"));
        assert_eq!(context.worktree.as_deref(), Some("task-1"));
        assert_eq!(context.repository.as_deref(), Some("main"));
    }

    #[test]
    fn outside_a_repository_and_relative_paths_are_none() {
        assert_eq!(resolve("/tmp/scratch", reader(&[])).unwrap(), None);
        assert_eq!(resolve("relative/dir", reader(&[])).unwrap(), None);
    }

    #[test]
    fn windows_hosts_use_their_own_separators() {
        let context = resolve("C:\\Users\\me\\repo\\src", reader(&[("C:\\Users\\me\\repo\\.git\\HEAD", "ref: refs/heads/main")]))
            .unwrap()
            .unwrap();
        assert_eq!(context.branch.as_deref(), Some("main"));
        assert_eq!(context.repository.as_deref(), Some("repo"));
        assert_eq!(PathStyle::Windows.ancestors("C:\\a\\b"), vec!["C:\\a\\b", "C:\\a", "C:\\"]);
        assert_eq!(PathStyle::Windows.ancestors("\\\\server\\share\\repo"), vec!["\\\\server\\share\\repo", "\\\\server\\share\\"]);
        // A pointer that is not a drive path never slices inside a character.
        assert_eq!(PathStyle::Windows.normalize("目录/a/../b"), "目录\\b");
    }

    #[test]
    fn a_read_failure_is_an_error_not_a_missing_repository() {
        let failing = |_: &[String]| -> Result<Vec<Option<String>>, RemoteError> { Err(RemoteError::NotFound) };
        assert!(resolve("/repo", failing).is_err());
    }
}
