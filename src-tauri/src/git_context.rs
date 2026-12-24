//! Best-effort Git context for a workbench directory.
//!
//! The workbench shows the branch (and worktree) a session works in as a quiet hint.
//! It reads `.git` metadata directly instead of starting `git`, so it costs a few
//! small file reads, never opens a console window, and works without Git installed.
//! Anything unexpected yields `None`; the hint simply stays hidden.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// How far up from the session directory a repository root is searched.
const MAX_DEPTH: usize = 48;
/// `HEAD`, `commondir` and `.git` pointer files are a line long; refuse anything large.
const MAX_POINTER_BYTES: u64 = 4096;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitContext {
    /// Checked-out branch, without `refs/heads/`.
    pub branch: Option<String>,
    /// Short commit when `HEAD` is detached.
    pub commit: Option<String>,
    /// Linked worktree name when the directory is not the main checkout.
    pub worktree: Option<String>,
    /// Folder name of the main checkout.
    pub repository: Option<String>,
    /// Canonical path of the main checkout.
    pub main_checkout: Option<String>,
}

/// Resolved repository root information for one local directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRootInfo {
    /// Canonical path of the repository's main checkout.
    pub main_checkout: String,
    /// Folder name of the main checkout.
    pub repository: Option<String>,
    /// Checked-out branch, without `refs/heads/`.
    pub branch: Option<String>,
    /// Short commit when `HEAD` is detached.
    pub commit: Option<String>,
    /// Linked worktree name when the directory is not the main checkout.
    pub worktree: Option<String>,
    /// Whether the directory sits in a linked worktree rather than the main checkout.
    pub is_worktree: bool,
}

/// One checkout of a repository: the main working tree or a linked worktree.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    /// Display name: the main checkout's folder name, or the linked worktree's name.
    pub name: String,
    /// Checked-out branch, without `refs/heads/`; `None` when detached.
    pub branch: Option<String>,
    /// Absolute path of this checkout's working tree.
    pub path: String,
    /// Whether the session's directory currently sits in this checkout.
    pub current: bool,
}

pub fn read(directory: &Path) -> Option<GitContext> {
    let (root, git_dir, linked) = locate(directory)?;
    let head = read_pointer(&git_dir.join("HEAD"))?;
    let (branch, commit) = parse_head(&head)?;
    let worktree = if linked { git_dir.file_name().map(|name| name.to_string_lossy().into_owned()) } else { None };
    let main_root = if linked { common_dir(&git_dir).and_then(|common| common.parent().map(Path::to_path_buf)) } else { Some(root) };
    let repository = main_root.as_ref().and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()));
    let main_checkout = main_root.as_deref().map(canonical_checkout_string);
    Some(GitContext { branch, commit, worktree, repository, main_checkout })
}

/// Resolve each local directory to its canonical repository main checkout and branch.
/// Covers both Cliora-managed and external linked worktrees without spawning `git`.
/// Directories outside a Git repository or unreadable entries are omitted.
pub fn resolve_git_roots(directories: &[String]) -> HashMap<String, GitRootInfo> {
    let mut resolved = HashMap::new();
    for raw in directories {
        if raw.trim().is_empty() || resolved.contains_key(raw) {
            continue;
        }
        let Some(context) = read(Path::new(raw)) else {
            continue;
        };
        let Some(main_checkout) = context.main_checkout else {
            continue;
        };
        let is_worktree = context.worktree.is_some();
        resolved.insert(
            raw.clone(),
            GitRootInfo {
                main_checkout,
                repository: context.repository,
                branch: context.branch,
                commit: context.commit,
                worktree: context.worktree,
                is_worktree,
            },
        );
    }
    resolved
}

fn canonical_checkout_string(path: &Path) -> String {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    crate::launch::terminal_path(&canonical).unwrap_or_else(|_| canonical.to_string_lossy().into_owned())
}

/// Resolve only the main checkout. Launch/settings callers do not need to enumerate
/// every sibling worktree and read all their HEAD/gitdir files just to get this path.
pub(crate) fn main_checkout(directory: &Path) -> Option<PathBuf> {
    let (root, git_dir, linked) = locate(directory)?;
    let common = if linked { common_dir(&git_dir)? } else { git_dir };
    Some(common.parent().map(Path::to_path_buf).unwrap_or(root))
}

/// Verified local identity used by project organization; display names are not identity.
pub(crate) fn repository_identity(directory: &Path) -> Option<(PathBuf, PathBuf)> {
    let (root, git_dir, linked) = locate(directory)?;
    let common = if linked { common_dir(&git_dir)? } else { git_dir };
    Some((root.canonicalize().ok()?, common.canonicalize().ok()?))
}

/// Every checkout of the repository that contains `directory`: the main working
/// tree first, then each linked worktree. Reads `.git` metadata directly, like
/// [`read`], so it never spawns `git`. Returns `None` outside a repository and
/// an empty list is never produced when inside one (the current checkout is
/// always present). The checkout holding `directory` is flagged `current`.
pub fn worktrees(directory: &Path) -> Option<Vec<Worktree>> {
    collect(directory).ok().flatten()
}

/// The same list for callers that must tell "not a repository" from "could not be
/// read": outside a repository is an empty list, an unreadable repository is an
/// error the menu can show and retry.
pub fn worktrees_checked(directory: &Path) -> Result<Vec<Worktree>, String> {
    Ok(collect(directory)?.unwrap_or_default())
}

/// `None` means `directory` is outside a repository; `Err` means it is inside one whose
/// worktree metadata could not be read.
fn collect(directory: &Path) -> Result<Option<Vec<Worktree>>, String> {
    let Some((root, git_dir, linked)) = locate(directory) else {
        return Ok(None);
    };
    // The common dir is the main checkout's `.git`; for the main checkout it is
    // the git dir itself, for a linked worktree it is resolved via `commondir`.
    let common = if linked {
        common_dir(&git_dir).ok_or_else(|| "Git 工作树的公共目录无法读取。".to_string())?
    } else {
        git_dir.clone()
    };
    let main_root = common.parent().map(Path::to_path_buf).unwrap_or(root);
    // The working tree the session currently sits in, used to flag `current`.
    let active = if linked { worktree_tree(&git_dir) } else { Some(main_root.clone()) };
    let head = read_pointer(&common.join("HEAD"))
        .ok_or_else(|| "Git 仓库的 HEAD 无法读取，无法列出工作树。".to_string())?;
    if parse_head(&head).is_none() {
        return Err("Git 仓库的 HEAD 无法解析，无法列出工作树。".into());
    }

    let mut out = Vec::new();
    out.push(worktree_entry(
        main_root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "main".to_owned()),
        &common.join("HEAD"),
        main_root.clone(),
        active.as_deref(),
    ));

    let linked_dir = common.join("worktrees");
    if linked_dir.exists() {
        let entries = std::fs::read_dir(&linked_dir)
            .map_err(|error| format!("Git 的工作树列表无法读取：{error}"))?;
        let mut admin_dirs: Vec<_> = entries.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()).collect();
        admin_dirs.sort();
        for admin in admin_dirs {
            let Some(tree) = worktree_tree(&admin) else { continue };
            let name = admin.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            if name.is_empty() { continue; }
            out.push(worktree_entry(name, &admin.join("HEAD"), tree, active.as_deref()));
        }
    }
    Ok(Some(out))
}

fn worktree_entry(name: String, head_path: &Path, tree: PathBuf, active: Option<&Path>) -> Worktree {
    let branch = read_pointer(head_path).and_then(|head| parse_head(&head)).and_then(|(branch, _)| branch);
    let current = active.is_some_and(|path| path == tree);
    Worktree { name, branch, path: tree.to_string_lossy().into_owned(), current }
}

/// Working-tree path of a linked worktree, from its `gitdir` pointer file.
/// `<common>/worktrees/<name>/gitdir` holds the path of the checkout's `.git`
/// file, whose parent is the working tree.
fn worktree_tree(admin: &Path) -> Option<PathBuf> {
    let pointer = read_pointer(&admin.join("gitdir"))?;
    let git_file = normalize(&absolute(admin, pointer.trim()));
    git_file.parent().map(Path::to_path_buf)
}

/// Working-tree root, its Git directory, and whether it is a linked worktree.
fn locate(directory: &Path) -> Option<(PathBuf, PathBuf, bool)> {
    for candidate in directory.ancestors().take(MAX_DEPTH) {
        let dot_git = candidate.join(".git");
        let Ok(meta) = std::fs::metadata(&dot_git) else { continue };
        if meta.is_dir() {
            return Some((candidate.to_path_buf(), dot_git, false));
        }
        if meta.is_file() {
            let pointer = read_pointer(&dot_git)?;
            let target = pointer.strip_prefix("gitdir:")?.trim();
            let git_dir = absolute(candidate, target);
            // Linked worktrees live in <common>/worktrees/<name>; submodules use a `.git`
            // file too but point into <common>/modules/<name>.
            let linked = git_dir.parent().and_then(Path::file_name).is_some_and(|name| name == "worktrees");
            return Some((candidate.to_path_buf(), git_dir, linked));
        }
    }
    None
}

fn common_dir(git_dir: &Path) -> Option<PathBuf> {
    let pointer = read_pointer(&git_dir.join("commondir"))?;
    Some(normalize(&absolute(git_dir, pointer.trim())))
}

pub(crate) fn parse_head(head: &str) -> Option<(Option<String>, Option<String>)> {
    let head = head.trim();
    if let Some(reference) = head.strip_prefix("ref:") {
        let reference = reference.trim();
        let name = reference.strip_prefix("refs/heads/").unwrap_or(reference);
        if name.is_empty() {
            return None;
        }
        return Some((Some(name.to_owned()), None));
    }
    if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some((None, Some(head[..7].to_ascii_lowercase())));
    }
    None
}

fn read_pointer(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_POINTER_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    Some(text.lines().next().unwrap_or_default().to_owned())
}

fn absolute(base: &Path, target: &str) -> PathBuf {
    let target = Path::new(target);
    if target.is_absolute() { target.to_path_buf() } else { base.join(target) }
}

/// Resolve `.`/`..` lexically; `commondir` is usually `../..`.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::ParentDir => { out.pop(); }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
#[path = "../../tests/launch/git_context.rs"]
mod tests;

#[cfg(test)]
mod root_resolution_tests {
    use super::*;

    #[test]
    fn read_serializes_main_checkout_and_resolve_git_roots_groups_worktrees() {
        let base = tempfile::tempdir().unwrap();
        let main = base.path().join("alpha");
        let other = base.path().join("nested/alpha");
        let plain = base.path().join("plain");
        std::fs::create_dir_all(main.join(".git/worktrees/alpha-feat")).unwrap();
        std::fs::create_dir_all(main.join("src")).unwrap();
        std::fs::create_dir_all(other.join(".git")).unwrap();
        std::fs::create_dir_all(&plain).unwrap();

        std::fs::write(main.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(main.join(".git/worktrees/alpha-feat/HEAD"), "ref: refs/heads/feat/ui\n").unwrap();
        std::fs::write(main.join(".git/worktrees/alpha-feat/commondir"), "../..\n").unwrap();

        let linked = base.path().join("external-wt");
        std::fs::create_dir_all(linked.join("pkg")).unwrap();
        std::fs::write(
            linked.join(".git"),
            format!("gitdir: {}\n", main.join(".git/worktrees/alpha-feat").display()),
        )
        .unwrap();

        std::fs::write(other.join(".git/HEAD"), "ref: refs/heads/develop\n").unwrap();

        let expected_main = canonical_checkout_string(&main);
        let expected_other = canonical_checkout_string(&other);

        let ctx = read(&linked.join("pkg")).expect("linked context");
        assert_eq!(ctx.main_checkout.as_deref(), Some(expected_main.as_str()));
        let json = serde_json::to_value(&ctx).unwrap();
        assert_eq!(json["mainCheckout"], expected_main);

        let inputs = vec![
            main.join("src").to_string_lossy().into_owned(),
            linked.join("pkg").to_string_lossy().into_owned(),
            other.to_string_lossy().into_owned(),
            plain.to_string_lossy().into_owned(),
            String::new(),
        ];
        let map = resolve_git_roots(&inputs);
        assert_eq!(map.len(), 3);

        let main_info = &map[&inputs[0]];
        assert_eq!(main_info.main_checkout, expected_main);
        assert_eq!(main_info.branch.as_deref(), Some("main"));
        assert!(!main_info.is_worktree);

        let wt_info = &map[&inputs[1]];
        assert_eq!(wt_info.main_checkout, expected_main);
        assert_eq!(wt_info.branch.as_deref(), Some("feat/ui"));
        assert_eq!(wt_info.worktree.as_deref(), Some("alpha-feat"));
        assert!(wt_info.is_worktree);

        // Same-named independent repo in another folder keeps its own canonical main checkout.
        let other_info = &map[&inputs[2]];
        assert_eq!(other_info.main_checkout, expected_other);
        assert_ne!(other_info.main_checkout, expected_main);
        assert_eq!(other_info.branch.as_deref(), Some("develop"));
        assert!(!other_info.is_worktree);

        assert!(!map.contains_key(&inputs[3]));
        assert!(!map.contains_key(&inputs[4]));
    }
}
