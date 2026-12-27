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

