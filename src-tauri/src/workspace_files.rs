//! Read-only workspace file tree & bounded source viewer shared by desktop
//! (`AcpFileBrowser`) and the mobile companion (`WorkspaceListTree` /
//! `WorkspaceReadFile`).
//!
//! Security & memory invariants:
//! - Reuses `safe_fs` to enforce strict canonical containment inside the
//!   workspace root and refuses Cliora's own protected directories.
//! - Rejects path traversal (`..`), absolute paths, control characters, and
//!   symlinks resolving outside the workspace root.
//! - Bounds directory listings, search walks, and file reads (default 512 KiB,
//!   hard cap 1 MiB) so neither desktop memory nor mobile's 8 MiB frame limit
//!   can be exhausted.
//! - Never reads or decrypts Prompt Secrets or credentials.

use std::collections::VecDeque;
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::safe_fs::{self, Expect, Resolved};

/// Default maximum file size returned in one preview (512 KiB).
pub const DEFAULT_MAX_READ_BYTES: u64 = 512 * 1024;
/// Hard ceiling for any single file read (1 MiB, well below mobile's 8 MiB frame cap).
pub const HARD_MAX_READ_BYTES: u64 = 1024 * 1024;
/// Default max entries returned for one directory listing or search query.
pub const DEFAULT_TREE_LIMIT: usize = 500;
/// Hard ceiling on entries returned from `list_tree`.
pub const MAX_TREE_LIMIT: usize = 1000;
/// Maximum filesystem nodes inspected during a recursive filename search.
const MAX_SEARCH_VISITED: usize = 12_000;
/// Prefix length checked for NUL bytes when classifying binary files.
const BINARY_SNIFF_BYTES: usize = 8192;

/// High-frequency build/VCS noise entries hidden by default unless `show_hidden` is true.
const NOISE_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".nuxt",
    "__pycache__",
    ".DS_Store",
    ".venv",
    ".turbo",
    ".cache",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEntryKind {
    Dir,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTreeEntry {
    pub name: String,
    /// Relative path inside the workspace root, always using `/` separators.
    pub path: String,
    pub kind: WorkspaceEntryKind,
    pub size_bytes: Option<u64>,
    pub has_children: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTreeListing {
    pub root: String,
    pub relative_path: String,
    pub entries: Vec<WorkspaceTreeEntry>,
    pub truncated: bool,
    pub show_hidden: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceFileStatus {
    Ok,
    Binary,
    TooLarge,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContent {
    pub path: String,
    pub status: WorkspaceFileStatus,
    pub content: Option<String>,
    pub size_bytes: u64,
    pub total_lines: Option<u32>,
    pub start_line: Option<u32>,
    pub end_line: Option<u32>,
    pub truncated: bool,
    pub language: Option<String>,
    pub reason: Option<String>,
}

/// Normalize and validate a caller-supplied relative path.
/// Returns `Ok(vec_of_normal_segments)` or an error if traversal/absolute/invalid.
fn validate_relative_segments(relative_path: &str) -> Result<Vec<String>, String> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(Vec::new());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("路径包含无效控制字符".into());
    }
    // Normalize Windows separators to `/` for uniform component checks.
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err("只允许工作区内的相对路径".into());
    }
    let mut segments = Vec::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("路径越界：不允许使用上级目录穿越 (..)".into());
        }
        if part.contains(':') {
            return Err("路径包含非法字符".into());
        }
        segments.push(part.to_owned());
    }
    // Double-check through std::path::Path components.
    let joined: PathBuf = segments.iter().collect();
    for component in joined.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err("只允许工作区内的相对路径".into());
        }
    }
    Ok(segments)
}

// canonicalize adds a verbatim prefix on Windows. Convert only internally
// resolved local drive paths back to input syntax before safe_fs checks them.
// Leave UNC, device paths and non-Unicode names untouched so they fail closed.
fn local_disk_path(path: &Path) -> &Path {
    #[cfg(windows)]
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        if matches!(prefix.kind(), std::path::Prefix::VerbatimDisk(_)) {
            if let Some(disk) = path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
                return Path::new(disk);
            }
        }
    }
    path
}

fn resolve_inside_with_protected(
    root: &Path,
    relative_path: &str,
    expect: Expect,
    protected: &[PathBuf],
) -> Result<(PathBuf, PathBuf, String), String> {
    let canonical_root = safe_fs::canonical_root(root)?;
    safe_fs::check_kind(&canonical_root, Expect::Directory)?;
    if safe_fs::is_protected(&canonical_root, protected) {
        return Err(safe_fs::PROTECTED_MESSAGE.into());
    }

    let segments = validate_relative_segments(relative_path)?;
    let mut candidate = local_disk_path(&canonical_root).to_path_buf();
    for seg in &segments {
        candidate.push(seg);
    }

    let resolved = safe_fs::resolve_target_protected(&canonical_root, &candidate, expect, protected)?;
    match resolved {
        Resolved::Inside(canonical_target) => {
            let rel = segments.join("/");
            Ok((canonical_root, canonical_target, rel))
        }
        Resolved::Outside(_) => Err("路径越界或符号链接指向工作区外部，已拒绝访问".into()),
    }
}

fn is_noise_name(name: &str) -> bool {
    NOISE_NAMES.contains(&name)
}

fn redirects_path(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions also redirect traversal, but are not symbolic links.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn entry_within_root(
    canonical_root: &Path,
    entry_path: &Path,
    protected: &[PathBuf],
) -> Option<(PathBuf, bool)> {
    let symlink_meta = std::fs::symlink_metadata(entry_path).ok()?;
    if redirects_path(&symlink_meta) {
        let Resolved::Inside(canonical) =
            safe_fs::resolve_within_protected(canonical_root, local_disk_path(entry_path), protected).ok()?
        else {
            return None;
        };
        let meta = std::fs::metadata(&canonical).ok()?;
        if meta.is_dir() {
            Some((canonical, true))
        } else if meta.is_file() {
            Some((canonical, false))
        } else {
            None
        }
    } else if symlink_meta.is_dir() {
        if safe_fs::is_protected(entry_path, protected) {
            return None;
        }
        Some((entry_path.to_path_buf(), true))
    } else if symlink_meta.is_file() {
        if safe_fs::is_protected(entry_path, protected) {
            return None;
        }
        Some((entry_path.to_path_buf(), false))
    } else {
        None
    }
}

fn dir_has_children(dir: &Path, show_hidden: bool) -> bool {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !show_hidden && is_noise_name(&name) {
            continue;
        }
        return true;
    }
    false
}

/// List a workspace directory lazily, or filter filenames across the subtree
/// when `query` is non-empty.
pub fn list_tree(
    root: &Path,
    relative_path: Option<&str>,
    show_hidden: bool,
    query: Option<&str>,
    limit: Option<usize>,
) -> Result<WorkspaceTreeListing, String> {
    list_tree_protected(root, relative_path, show_hidden, query, limit, &safe_fs::protected_roots())
}

fn list_tree_protected(
    root: &Path,
    relative_path: Option<&str>,
    show_hidden: bool,
    query: Option<&str>,
    limit: Option<usize>,
    protected: &[PathBuf],
) -> Result<WorkspaceTreeListing, String> {
    let rel_input = relative_path.unwrap_or("");
    let (canonical_root, target_dir, clean_rel) =
        resolve_inside_with_protected(root, rel_input, Expect::Directory, protected)?;
    let max_entries = limit.unwrap_or(DEFAULT_TREE_LIMIT).clamp(1, MAX_TREE_LIMIT);
    let needle = query.map(str::trim).filter(|q| !q.is_empty()).map(str::to_lowercase);

    if let Some(needle) = needle {
        return search_tree_protected(
            &canonical_root,
            &target_dir,
            &clean_rel,
            show_hidden,
            &needle,
            max_entries,
            protected,
        );
    }

    let read_dir = std::fs::read_dir(&target_dir)
        .map_err(|error| format!("无法读取目录：{error}"))?;
    let mut entries = Vec::new();

    for item in read_dir {
        let Ok(item) = item else { continue };
        let name = item.file_name().to_string_lossy().into_owned();
        if !show_hidden && is_noise_name(&name) {
            continue;
        }
        let item_path = item.path();
        let Some((resolved_path, is_dir)) = entry_within_root(&canonical_root, &item_path, protected) else {
            continue;
        };
        let rel_path = if clean_rel.is_empty() {
            name.clone()
        } else {
            format!("{clean_rel}/{name}")
        };
        if is_dir {
            entries.push(WorkspaceTreeEntry {
                name,
                path: rel_path,
                kind: WorkspaceEntryKind::Dir,
                size_bytes: None,
                has_children: Some(dir_has_children(&resolved_path, show_hidden)),
            });
        } else {
            let size = std::fs::metadata(&resolved_path).ok().map(|m| m.len());
            entries.push(WorkspaceTreeEntry {
                name,
                path: rel_path,
                kind: WorkspaceEntryKind::File,
                size_bytes: size,
                has_children: None,
            });
        }
    }

    entries.sort_by(|a, b| {
        let kind_rank = |k: WorkspaceEntryKind| match k {
            WorkspaceEntryKind::Dir => 0u8,
            WorkspaceEntryKind::File => 1u8,
        };
        kind_rank(a.kind)
            .cmp(&kind_rank(b.kind))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let truncated = entries.len() > max_entries;
    if truncated {
        entries.truncate(max_entries);
    }

    Ok(WorkspaceTreeListing {
        root: safe_fs::display(&canonical_root),
        relative_path: clean_rel,
        entries,
        truncated,
        show_hidden,
    })
}

fn search_tree_protected(
    canonical_root: &Path,
    start_dir: &Path,
    start_rel: &str,
    show_hidden: bool,
    needle: &str,
    max_entries: usize,
    protected: &[PathBuf],
) -> Result<WorkspaceTreeListing, String> {
    let mut queue: VecDeque<(PathBuf, String)> = VecDeque::new();
    queue.push_back((start_dir.to_path_buf(), start_rel.to_owned()));
    let mut visited = 0usize;
    let mut matches: Vec<(u8, WorkspaceTreeEntry)> = Vec::new();
    let mut truncated = false;

    while let Some((dir, rel_prefix)) = queue.pop_front() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            visited += 1;
            if visited > MAX_SEARCH_VISITED {
                truncated = true;
                break;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            if !show_hidden && is_noise_name(&name) {
                continue;
            }
            let item_path = item.path();
            // Never recurse into symlinks during search to prevent symlink loops.
            let Ok(sym_meta) = std::fs::symlink_metadata(&item_path) else {
                continue;
            };
            if redirects_path(&sym_meta) {
                continue;
            }
            if safe_fs::is_protected(&item_path, protected) {
                continue;
            }
            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            let is_dir = sym_meta.is_dir();
            let is_file = sym_meta.is_file();
            if !is_dir && !is_file {
                continue;
            }
            if is_dir {
                queue.push_back((item_path.clone(), rel_path.clone()));
            }
            let lower_name = name.to_lowercase();
            let lower_path = rel_path.to_lowercase();
            let rank = if lower_name == needle {
                Some(0u8)
            } else if lower_name.starts_with(needle) {
                Some(1u8)
            } else if lower_name.contains(needle) {
                Some(2u8)
            } else if lower_path.contains(needle) {
                Some(3u8)
            } else {
                None
            };
            if let Some(rank) = rank {
                matches.push((
                    rank,
                    WorkspaceTreeEntry {
                        name,
                        path: rel_path,
                        kind: if is_dir { WorkspaceEntryKind::Dir } else { WorkspaceEntryKind::File },
                        size_bytes: if is_file { Some(sym_meta.len()) } else { None },
                        has_children: if is_dir { Some(true) } else { None },
                    },
                ));
            }
        }
        if truncated {
            break;
        }
    }

    matches.sort_by(|(ra, a), (rb, b)| {
        ra.cmp(rb)
            .then_with(|| a.path.len().cmp(&b.path.len()))
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });

    if matches.len() > max_entries {
        matches.truncate(max_entries);
        truncated = true;
    }

    Ok(WorkspaceTreeListing {
        root: safe_fs::display(canonical_root),
        relative_path: start_rel.to_owned(),
        entries: matches.into_iter().map(|(_, entry)| entry).collect(),
        truncated,
        show_hidden,
    })
}

/// Infer a canonical language identifier (aligned with `acpHighlight.ts`) from
/// a file path's name or extension.
pub fn infer_language(path: &str) -> Option<String> {
    let file_name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    if file_name == "dockerfile" || file_name.starts_with("dockerfile.") || file_name == "containerfile" {
        return Some("dockerfile".into());
    }
    if file_name == "cmakelists.txt" {
        return Some("cmake".into());
    }
    if file_name == ".gitignore" || file_name == ".editorconfig" || file_name.starts_with(".env") {
        return Some("ini".into());
    }

    let ext = Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())?;
    let lang = match ext {
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "json" | "jsonc" | "json5" => "json",
        "rs" => "rust",
        "py" | "pyi" => "python",
        "sh" | "bash" | "zsh" => "shell",
        "toml" => "toml",
        "yml" | "yaml" => "yaml",
        "go" => "go",
        "css" | "scss" | "less" => "css",
        "html" | "htm" | "xml" | "svg" | "vue" => "html",
        "sql" => "sql",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => "cpp",
        "java" => "java",
        "cs" => "csharp",
        "kt" | "kts" => "kotlin",
        "scala" => "scala",
        "dart" => "dart",
        "m" | "mm" => "objectivec",
        "php" => "php",
        "swift" => "swift",
        "rb" => "ruby",
        "diff" | "patch" => "diff",
        "md" | "mdx" | "markdown" => "markdown",
        "ini" | "conf" | "cfg" | "properties" => "ini",
        "ps1" | "psm1" => "powershell",
        "lua" => "lua",
        "cmake" => "cmake",
        "proto" => "protobuf",
        _ => return None,
    };
    Some(lang.into())
}

/// Read a workspace file strictly within `root`, enforcing size and binary
/// guards. Never returns secret values or escapes the workspace root.
pub fn read_file(
    root: &Path,
    relative_path: &str,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<WorkspaceFileContent, String> {
    read_file_protected(
        root,
        relative_path,
        start_line,
        max_lines,
        max_bytes,
        &safe_fs::protected_roots(),
    )
}

fn read_file_protected(
    root: &Path,
    relative_path: &str,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
    protected: &[PathBuf],
) -> Result<WorkspaceFileContent, String> {
    if relative_path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let (_canonical_root, canonical_target, clean_rel) =
        resolve_inside_with_protected(root, relative_path, Expect::File, protected)?;
    let language = infer_language(&clean_rel);

    let effective_max = max_bytes
        .unwrap_or(DEFAULT_MAX_READ_BYTES)
        .clamp(1024, HARD_MAX_READ_BYTES);
    let metadata = std::fs::metadata(&canonical_target)
        .map_err(|error| format!("无法读取文件信息：{error}"))?;
    let size_bytes = metadata.len();

    if size_bytes > effective_max {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::TooLarge,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: true,
            language,
            reason: Some(format!(
                "文件大小 ({} KiB) 超过只读预览上限 ({} KiB)",
                size_bytes.div_ceil(1024),
                effective_max.div_ceil(1024)
            )),
        });
    }

    let file = File::open(&canonical_target)
        .map_err(|error| format!("无法打开文件：{error}"))?;
    let mut bytes = Vec::with_capacity(size_bytes.min(effective_max) as usize);
    file.take(effective_max + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取文件：{error}"))?;

    if bytes.len() as u64 > effective_max {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::TooLarge,
            content: None,
            size_bytes: bytes.len() as u64,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: true,
            language,
            reason: Some(format!(
                "文件大小超过只读预览上限 ({} KiB)",
                effective_max.div_ceil(1024)
            )),
        });
    }

    let sniff_len = bytes.len().min(BINARY_SNIFF_BYTES);
    if bytes[..sniff_len].contains(&0) {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::Binary,
            content: None,
            size_bytes: bytes.len() as u64,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: false,
            language: None,
            reason: Some("二进制文件，暂不支持源码预览".into()),
        });
    }

    let Ok(text) = String::from_utf8(bytes) else {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::Binary,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: false,
            language: None,
            reason: Some("非 UTF-8 编码或二进制文件，暂不支持源码预览".into()),
        });
    };

    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len() as u32;

    if start_line.is_none() && max_lines.is_none() {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::Ok,
            content: Some(text),
            size_bytes,
            total_lines: Some(total_lines),
            start_line: Some(if total_lines == 0 { 0 } else { 1 }),
            end_line: Some(total_lines),
            truncated: false,
            language,
            reason: None,
        });
    }

    let start_1 = start_line.unwrap_or(1).max(1);
    let start_idx = (start_1 - 1) as usize;
    if start_idx >= all_lines.len() {
        return Ok(WorkspaceFileContent {
            path: clean_rel,
            status: WorkspaceFileStatus::Ok,
            content: Some(String::new()),
            size_bytes,
            total_lines: Some(total_lines),
            start_line: Some(start_1),
            end_line: Some(start_1.saturating_sub(1)),
            truncated: false,
            language,
            reason: None,
        });
    }

    let take_count = max_lines
        .map(|m| (m as usize).max(1))
        .unwrap_or(all_lines.len() - start_idx);
    let end_idx = (start_idx + take_count).min(all_lines.len());
    let sliced = all_lines[start_idx..end_idx].join("\n");
    let truncated = end_idx < all_lines.len();

    Ok(WorkspaceFileContent {
        path: clean_rel,
        status: WorkspaceFileStatus::Ok,
        content: Some(sliced),
        size_bytes,
        total_lines: Some(total_lines),
        start_line: Some(start_1),
        end_line: Some(end_idx as u32),
        truncated,
        language,
        reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn canonical_workspace_accepts_relative_files_but_not_verbatim_input() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("测试.txt");
        std::fs::write(&file, "ok").unwrap();
        let read = |name: &str| read_file_protected(&root, name, None, None, None, &[]);
        assert_eq!(read("测试.txt").unwrap().content.as_deref(), Some("ok"));
        assert!(read(file.to_str().unwrap()).is_err());
        assert!(safe_fs::check_syntax(&file).is_err());
        assert!(read("测试.txt:stream").is_err());
        assert!(read("NUL.txt").is_err());
        assert!(read("../测试.txt").is_err());
    }

    #[test]
    #[cfg(windows)]
    fn junctions_cannot_escape_or_loop_during_workspace_search() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("needle-secret.txt"), "outside").unwrap();
        std::fs::write(root.join("needle-local.txt"), "local").unwrap();
        for (name, destination) in [("escape", &outside), ("loop", &root)] {
            let result = std::process::Command::new("cmd.exe")
                .current_dir(&root)
                .args(["/D", "/C", "mklink", "/J", name])
                .arg(destination)
                .output()
                .unwrap();
            assert!(result.status.success(), "{result:?}");
        }
        let list = |path, query| list_tree_protected(&root, path, true, query, None, &[]);
        assert!(list(None, None).unwrap().entries.iter().all(|e| e.name != "escape"));
        assert!(list(Some("escape"), None).is_err());
        assert!(read_file_protected(&root, "escape/needle-secret.txt", None, None, None, &[]).is_err());
        let search = list(None, Some("needle")).unwrap();
        assert!(!search.truncated);
        assert_eq!(search.entries.len(), 1);
        assert_eq!(search.entries[0].path, "needle-local.txt");
    }

    #[test]
    fn list_tree_sorts_dirs_first_hides_noise_and_supports_search() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/components")).unwrap();
        std::fs::create_dir_all(dir.path().join(".git/objects")).unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::write(dir.path().join("README.md"), "# hello\n").unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(dir.path().join("src/components/App.tsx"), "export const App = () => null;\n").unwrap();
        std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        let root_listing = list_tree_protected(dir.path(), None, false, None, None, &[]).unwrap();
        let names: Vec<&str> = root_listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["src", "README.md"]);
        assert_eq!(root_listing.entries[0].kind, WorkspaceEntryKind::Dir);
        assert_eq!(root_listing.entries[0].has_children, Some(true));
        assert_eq!(root_listing.entries[1].kind, WorkspaceEntryKind::File);

        let with_hidden = list_tree_protected(dir.path(), None, true, None, None, &[]).unwrap();
        let hidden_names: Vec<&str> = with_hidden.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(hidden_names.contains(&".git"));
        assert!(hidden_names.contains(&"node_modules"));

        let search = list_tree_protected(dir.path(), None, false, Some("app.tsx"), None, &[]).unwrap();
        assert_eq!(search.entries.len(), 1);
        assert_eq!(search.entries[0].path, "src/components/App.tsx");
    }

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ok.txt"), "ok").unwrap();

        assert!(read_file_protected(dir.path(), "../etc/passwd", None, None, None, &[]).is_err());
        assert!(read_file_protected(dir.path(), "/etc/passwd", None, None, None, &[]).is_err());
        assert!(list_tree_protected(dir.path(), Some("../../"), false, None, None, &[]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape_in_list_and_read() {
        let outside = tempfile::tempdir().unwrap();
        let secret_file = outside.path().join("secret.txt");
        std::fs::write(&secret_file, "TOP_SECRET_VALUE").unwrap();
        let outside_dir = outside.path().join("outside_dir");
        std::fs::create_dir(&outside_dir).unwrap();
        std::fs::write(outside_dir.join("leak.txt"), "LEAK").unwrap();

        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join("safe.txt"), "safe").unwrap();
        std::os::unix::fs::symlink(&secret_file, workspace.path().join("escape_file.txt")).unwrap();
        std::os::unix::fs::symlink(&outside_dir, workspace.path().join("escape_dir")).unwrap();

        // Direct read through symlink escaping workspace must fail.
        let err = read_file_protected(workspace.path(), "escape_file.txt", None, None, None, &[]).unwrap_err();
        assert!(err.contains("越界") || err.contains("外部"), "unexpected error: {err}");

        // Listing through symlink dir escaping workspace must fail.
        assert!(list_tree_protected(workspace.path(), Some("escape_dir"), false, None, None, &[]).is_err());
        assert!(read_file_protected(workspace.path(), "escape_dir/leak.txt", None, None, None, &[]).is_err());

        // Root listing must exclude escaping symlinks.
        let listing = list_tree_protected(workspace.path(), None, true, None, None, &[]).unwrap();
        let paths: Vec<&str> = listing.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["safe.txt"]);
    }

    #[test]
    fn guards_binary_oversized_and_protected_dirs() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("bin.dat"), b"\x89PNG\r\n\x1a\n\x00\x00\x00").unwrap();
        std::fs::write(dir.path().join("huge.txt"), "a".repeat(2048)).unwrap();
        std::fs::write(dir.path().join("code.rs"), "line1\nline2\nline3\nline4").unwrap();

        let bin = read_file_protected(dir.path(), "bin.dat", None, None, None, &[]).unwrap();
        assert_eq!(bin.status, WorkspaceFileStatus::Binary);
        assert!(bin.content.is_none());

        let huge = read_file_protected(dir.path(), "huge.txt", None, None, Some(1024), &[]).unwrap();
        assert_eq!(huge.status, WorkspaceFileStatus::TooLarge);
        assert!(huge.content.is_none());
        assert!(huge.truncated);

        let sliced = read_file_protected(dir.path(), "code.rs", Some(2), Some(2), None, &[]).unwrap();
        assert_eq!(sliced.status, WorkspaceFileStatus::Ok);
        assert_eq!(sliced.content.as_deref(), Some("line2\nline3"));
        assert_eq!(sliced.total_lines, Some(4));
        assert_eq!(sliced.start_line, Some(2));
        assert_eq!(sliced.end_line, Some(3));
        assert!(sliced.truncated);
        assert_eq!(sliced.language.as_deref(), Some("rust"));

        // Protected directory rejection
        let protected_err = list_tree_protected(dir.path(), None, false, None, None, &[dir.path().to_path_buf()]).unwrap_err();
        assert_eq!(protected_err, safe_fs::PROTECTED_MESSAGE);
    }
}
