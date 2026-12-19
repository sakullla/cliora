//! Thin mobile RPC delegation adapter over the canonical `crate::workspace_files` module (R3).
//!
//! All read-only workspace directory listing and bounded source preview operations delegate
//! directly to `crate::workspace_files`, sharing `safe_fs` containment, symlink escape
//! rejection, protected directory guards, and hard 1 MiB byte ceilings with desktop.

use std::path::Path;

pub use crate::workspace_files::{
    WorkspaceEntryKind, WorkspaceFileContent, WorkspaceFileStatus, WorkspaceTreeEntry,
    WorkspaceTreeListing,
};

pub fn list_tree(
    root: &Path,
    relative_path: Option<&str>,
    show_hidden: bool,
    query: Option<&str>,
    limit: Option<usize>,
) -> Result<WorkspaceTreeListing, String> {
    crate::workspace_files::list_tree(root, relative_path, show_hidden, query, limit)
}

pub fn read_file(
    root: &Path,
    relative_path: &str,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<WorkspaceFileContent, String> {
    crate::workspace_files::read_file(root, relative_path, start_line, max_lines, max_bytes)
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
        std::fs::write(
            dir.path().join("src/main.rs"),
            "fn main() {\n    println!(\"hi\");\n}\n",
        )
        .unwrap();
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
