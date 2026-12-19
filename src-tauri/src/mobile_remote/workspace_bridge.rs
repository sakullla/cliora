//! Read-only workspace file tree & bounded code viewer bridge for Mobile Remote Control (R3).
//!
//! Matches `@m1-delivery`'s `crate::workspace_files` public JSON schema byte-for-byte
//! (`WorkspaceTreeListing` & `WorkspaceFileContent`, `#[serde(rename_all = "camelCase")]`)
//! while staying completely self-contained for zero-conflict integration.
//!
//! Security invariants:
//! - Reuses `crate::safe_fs::resolve_target` (canonical root boundary, symlink escape &
//!   `..` traversal rejection, protected Cliora data dir refusal).
//! - Hard byte cap <= 1 MiB (default 512 KiB) so responses always fit well inside the
//!   8 MiB `mobile-protocol` frame limit.
//! - Binary & oversized files return safe summary metadata without loading unbounded memory.

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::safe_fs::{self, Expect, Resolved};

pub const DEFAULT_TREE_LIMIT: usize = 200;
pub const MAX_TREE_LIMIT: usize = 500;
pub const DEFAULT_READ_MAX_BYTES: u64 = 512 * 1024;
pub const HARD_READ_MAX_BYTES: u64 = 1024 * 1024;
pub const DEFAULT_READ_MAX_LINES: u32 = 2_000;
pub const HARD_READ_MAX_LINES: u32 = 10_000;

const NOISY_HIDDEN_DIRS: &[&str] = &[".git", ".hg", ".svn", "node_modules", ".DS_Store"];

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEntryKind {
    Dir,
    File,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTreeEntry {
    pub name: String,
    pub path: String,
    pub kind: WorkspaceEntryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_children: Option<bool>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTreeListing {
    pub root: String,
    pub relative_path: String,
    pub entries: Vec<WorkspaceTreeEntry>,
    pub truncated: bool,
    pub show_hidden: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceFileStatus {
    Ok,
    Binary,
    TooLarge,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContent {
    pub path: String,
    pub status: WorkspaceFileStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_lines: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn sanitize_relative_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim().replace('\\', "/");
    let stripped = trimmed.trim_start_matches("./").trim_end_matches('/');
    if stripped.is_empty() || stripped == "." {
        return Ok(PathBuf::new());
    }
    let path = Path::new(stripped);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("路径不允许越界或包含绝对前缀".to_owned());
            }
        }
    }
    Ok(clean)
}

fn resolve_inside_workspace(
    root: &Path,
    relative: &Path,
    expect: Expect,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_root = safe_fs::canonical_root(root)?;
    let candidate = if relative.as_os_str().is_empty() {
        canonical_root.clone()
    } else {
        canonical_root.join(relative)
    };
    match safe_fs::resolve_target(&canonical_root, &candidate, expect)? {
        Resolved::Inside(target) => Ok((canonical_root, target)),
        Resolved::Outside(_) => Err("拒绝访问工作区根目录以外的路径或符号链接目标".to_owned()),
    }
}

fn to_posix_relative(root: &Path, target: &Path) -> String {
    target
        .strip_prefix(root)
        .unwrap_or(target)
        .to_string_lossy()
        .replace('\\', "/")
}

fn detect_language(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    let lang = match ext.as_str() {
        "rs" => "rust",
        "ts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "json" | "jsonc" => "json",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "md" | "mdx" => "markdown",
        "css" => "css",
        "scss" => "scss",
        "html" | "htm" => "html",
        "xml" | "svg" => "xml",
        "py" => "python",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cc" | "cpp" | "cxx" | "hpp" => "cpp",
        "sh" | "bash" | "zsh" => "bash",
        "sql" => "sql",
        "dockerfile" => "dockerfile",
        _ => return None,
    };
    Some(lang.to_owned())
}

/// List one directory level (or filtered view) strictly inside `root`.
pub fn list_tree(
    root: &Path,
    relative_path: Option<&str>,
    show_hidden: bool,
    query: Option<&str>,
    limit: Option<usize>,
) -> Result<WorkspaceTreeListing, String> {
    let rel = match relative_path {
        Some(raw) if !raw.trim().is_empty() => sanitize_relative_path(raw)?,
        _ => PathBuf::new(),
    };
    let (canonical_root, target_dir) = resolve_inside_workspace(root, &rel, Expect::Directory)?;
    let max_entries = limit
        .unwrap_or(DEFAULT_TREE_LIMIT)
        .clamp(1, MAX_TREE_LIMIT);
    let query_lower = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_ascii_lowercase);

    let read_dir = std::fs::read_dir(&target_dir)
        .map_err(|err| format!("无法读取目录内容：{err}"))?;

    let mut entries = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let is_hidden = name.starts_with('.');
        if !show_hidden && (is_hidden || NOISY_HIDDEN_DIRS.contains(&name.as_str())) {
            continue;
        }
        if let Some(ref q) = query_lower {
            if !name.to_ascii_lowercase().contains(q) {
                continue;
            }
        }

        let entry_path = entry.path();
        // Verify symlink targets stay inside workspace root; silently skip escaping links.
        let Ok(resolved) = safe_fs::resolve_within_protected(
            &canonical_root,
            &entry_path,
            &safe_fs::protected_roots(),
        ) else {
            continue;
        };
        let Resolved::Inside(canonical_entry) = resolved else {
            continue;
        };
        let Ok(meta) = std::fs::metadata(&canonical_entry) else {
            continue;
        };

        let kind = if meta.is_dir() {
            WorkspaceEntryKind::Dir
        } else if meta.is_file() {
            WorkspaceEntryKind::File
        } else {
            continue;
        };

        let rel_path = to_posix_relative(&canonical_root, &canonical_entry);
        let (size_bytes, has_children) = match kind {
            WorkspaceEntryKind::File => (Some(meta.len()), None),
            WorkspaceEntryKind::Dir => {
                let non_empty = std::fs::read_dir(&canonical_entry)
                    .ok()
                    .and_then(|mut it| it.next())
                    .is_some();
                (None, Some(non_empty))
            }
        };

        entries.push(WorkspaceTreeEntry {
            name,
            path: rel_path,
            kind,
            size_bytes,
            has_children,
        });
    }

    // Directories first, then alphabetical case-insensitive.
    entries.sort_by(|a, b| {
        let rank_a = u8::from(a.kind != WorkspaceEntryKind::Dir);
        let rank_b = u8::from(b.kind != WorkspaceEntryKind::Dir);
        rank_a
            .cmp(&rank_b)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let truncated = entries.len() > max_entries;
    if truncated {
        entries.truncate(max_entries);
    }

    Ok(WorkspaceTreeListing {
        root: canonical_root.to_string_lossy().into_owned(),
        relative_path: to_posix_relative(&canonical_root, &target_dir),
        entries,
        truncated,
        show_hidden,
    })
}

/// Read bounded source text for one file strictly inside `root`.
pub fn read_file(
    root: &Path,
    relative_path: &str,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<WorkspaceFileContent, String> {
    let rel = sanitize_relative_path(relative_path)?;
    if rel.as_os_str().is_empty() {
        return Err("文件路径不能为空".to_owned());
    }
    let (canonical_root, target_file) = resolve_inside_workspace(root, &rel, Expect::File)?;
    let posix_path = to_posix_relative(&canonical_root, &target_file);
    let language = detect_language(&target_file);

    let meta = std::fs::metadata(&target_file)
        .map_err(|err| format!("无法读取文件元数据：{err}"))?;
    let size_bytes = meta.len();
    let byte_cap = max_bytes
        .unwrap_or(DEFAULT_READ_MAX_BYTES)
        .clamp(1024, HARD_READ_MAX_BYTES);

    let mut file = File::open(&target_file).map_err(|err| format!("无法打开文件：{err}"))?;

    // Sniff first 8 KiB for binary NUL bytes before checking size cap so binaries report Binary.
    let sniff_len = (size_bytes as usize).min(8192);
    let mut sniff = vec![0u8; sniff_len];
    let n = file
        .read(&mut sniff)
        .map_err(|err| format!("读取文件失败：{err}"))?;
    sniff.truncate(n);
    if sniff.contains(&0) {
        return Ok(WorkspaceFileContent {
            path: posix_path,
            status: WorkspaceFileStatus::Binary,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: false,
            language,
            reason: Some("二进制文件不支持文本预览".to_owned()),
        });
    }

    if size_bytes > byte_cap {
        return Ok(WorkspaceFileContent {
            path: posix_path,
            status: WorkspaceFileStatus::TooLarge,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: true,
            language,
            reason: Some(format!(
                "文件体积超过单次预览上限（{} bytes > {} bytes）",
                size_bytes, byte_cap
            )),
        });
    }

    let mut raw = sniff;
    if (raw.len() as u64) < size_bytes {
        let remaining_cap = byte_cap.saturating_sub(raw.len() as u64) + 1;
        file.take(remaining_cap)
            .read_to_end(&mut raw)
            .map_err(|err| format!("读取文件失败：{err}"))?;
        if (raw.len() as u64) > byte_cap {
            return Ok(WorkspaceFileContent {
                path: posix_path,
                status: WorkspaceFileStatus::TooLarge,
                content: None,
                size_bytes: raw.len() as u64,
                total_lines: None,
                start_line: None,
                end_line: None,
                truncated: true,
                language,
                reason: Some("文件体积超过单次预览上限".to_owned()),
            });
        }
    }

    if raw.contains(&0) {
        return Ok(WorkspaceFileContent {
            path: posix_path,
            status: WorkspaceFileStatus::Binary,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: false,
            language,
            reason: Some("二进制文件不支持文本预览".to_owned()),
        });
    }

    let Ok(full_text) = String::from_utf8(raw) else {
        return Ok(WorkspaceFileContent {
            path: posix_path,
            status: WorkspaceFileStatus::Binary,
            content: None,
            size_bytes,
            total_lines: None,
            start_line: None,
            end_line: None,
            truncated: false,
            language,
            reason: Some("非 UTF-8 编码文件不支持文本预览".to_owned()),
        });
    };

    let all_lines: Vec<&str> = full_text.lines().collect();
    let total_lines = u32::try_from(all_lines.len()).unwrap_or(u32::MAX);
    let start = start_line.unwrap_or(1).max(1);
    let limit_lines = max_lines
        .unwrap_or(DEFAULT_READ_MAX_LINES)
        .clamp(1, HARD_READ_MAX_LINES);

    let start_idx = (start.saturating_sub(1) as usize).min(all_lines.len());
    let end_idx = start_idx
        .saturating_add(limit_lines as usize)
        .min(all_lines.len());
    let sliced = all_lines[start_idx..end_idx].join("\n");
    let truncated = end_idx < all_lines.len();
    let actual_end = if end_idx == start_idx {
        start
    } else {
        u32::try_from(end_idx).unwrap_or(u32::MAX)
    };

    Ok(WorkspaceFileContent {
        path: posix_path,
        status: WorkspaceFileStatus::Ok,
        content: Some(sliced),
        size_bytes,
        total_lines: Some(total_lines),
        start_line: Some(start),
        end_line: Some(actual_end),
        truncated,
        language,
        reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn lists_tree_reads_file_and_rejects_traversal_binary_oversized() {
        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {\n    println!(\"hi\");\n}\n").unwrap();
        std::fs::write(dir.path().join("bin.dat"), [0u8, 1, 2, 0, 255]).unwrap();
        std::fs::write(dir.path().join("big.txt"), "x".repeat(20_000)).unwrap();

        let tree = list_tree(dir.path(), None, false, None, None).unwrap();
        assert!(!tree.entries.iter().any(|e| e.name == ".git"));
        assert_eq!(tree.entries[0].name, "src");
        assert_eq!(tree.entries[0].kind, WorkspaceEntryKind::Dir);

        let file = read_file(dir.path(), "src/main.rs", Some(1), Some(2), None).unwrap();
        assert_eq!(file.status, WorkspaceFileStatus::Ok);
        assert_eq!(file.total_lines, Some(3));
        assert_eq!(file.start_line, Some(1));
        assert_eq!(file.end_line, Some(2));
        assert!(file.truncated);
        assert_eq!(file.language.as_deref(), Some("rust"));

        let bin = read_file(dir.path(), "bin.dat", None, None, None).unwrap();
        assert_eq!(bin.status, WorkspaceFileStatus::Binary);
        assert!(bin.content.is_none());

        let big = read_file(dir.path(), "big.txt", None, None, Some(2048)).unwrap();
        assert_eq!(big.status, WorkspaceFileStatus::TooLarge);
        assert!(big.content.is_none());

        assert!(read_file(dir.path(), "../etc/passwd", None, None, None).is_err());
        assert!(list_tree(dir.path(), Some("../../"), false, None, None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escaping_workspace_root() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let secret_file = outside.path().join("secret.txt");
        std::fs::write(&secret_file, "TOP_SECRET").unwrap();
        std::os::unix::fs::symlink(&secret_file, root.path().join("escape.txt")).unwrap();

        // File read must reject symlink outside root.
        assert!(read_file(root.path(), "escape.txt", None, None, None).is_err());
        // Tree listing must hide symlink escaping root.
        let tree = list_tree(root.path(), None, true, None, None).unwrap();
        assert!(!tree.entries.iter().any(|e| e.name == "escape.txt"));
    }
}
