//! Filesystem RPCs: `fs.list_dirs`, `fs.create_dir`, `fs.read_file`, and `fs.bundle_read`.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::{is_symlink_or_reparse, split_anchor_prefix, HostEnv};
use crate::protocol::{RpcError, RpcResponse};
use crate::server::CancelToken;
use crate::sys::{classify_dir_io_error, probe_accessible_directory};
use crate::tx;

pub const DEFAULT_LIST_LIMIT: usize = 200;
pub const MAX_LIST_LIMIT: usize = 2000;
pub const DEFAULT_READ_MAX_BYTES: usize = 16 * 1024 * 1024;
/// Leaves room for `MAX_RPC_JSON_LEN` (4 MiB) inside `MAX_FRAME_PAYLOAD` (32 MiB).
pub const HARD_READ_MAX_BYTES: usize = 27 * 1024 * 1024;
pub const DEFAULT_SCAN_MAX_ENTRIES: usize = 128;
pub const DEFAULT_SCAN_MAX_FILE_BYTES: usize = 262_144;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirsParams {
    pub parent: String,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirsResult {
    pub parent: String,
    pub items: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDirParams {
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDirResult {
    pub path: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileParams {
    pub path: String,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    #[serde(default)]
    pub allow_missing: bool,
    #[serde(default)]
    pub reject_symlink: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileResult {
    pub path: String,
    pub resolved_path: String,
    pub missing: bool,
    pub size: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleReadParams {
    #[serde(default)]
    pub consistent: bool,
    #[serde(default)]
    pub max_total_bytes: Option<usize>,
    #[serde(default)]
    pub files: Vec<BundleFileRequest>,
    #[serde(default)]
    pub scans: Vec<BundleScanRequest>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFileRequest {
    pub key: String,
    pub path: String,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    #[serde(default)]
    pub reject_symlink: bool,
    #[serde(default)]
    pub check_ancestors: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleScanRequest {
    pub key: String,
    pub root: String,
    pub mode: ScanMode,
    #[serde(default)]
    pub extension: Option<String>,
    #[serde(default)]
    pub max_entries: Option<usize>,
    #[serde(default)]
    pub max_file_bytes: Option<usize>,
    #[serde(default = "default_true")]
    pub reject_root_symlink: bool,
    #[serde(default = "default_true")]
    pub check_ancestors: bool,
    #[serde(default)]
    pub include_root_skill: bool,
    #[serde(default = "default_true")]
    pub recursive: bool,
    #[serde(default)]
    pub contain_within: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanMode {
    SkillMd,
    GlobExt,
    Directories,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleReadResult {
    pub files: Vec<BundleFileEntry>,
    pub scans: Vec<BundleScanResult>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFileEntry {
    pub key: String,
    pub path: String,
    pub resolved_path: String,
    /// `"ok"` | `"missing"` | `"too_large"` | `"unsafe"` | `"error"`
    pub status: String,
    pub sha256: String,
    pub byte_offset: usize,
    pub byte_len: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleScanResult {
    pub key: String,
    pub root: String,
    pub resolved_root: String,
    pub entries: Vec<BundleScannedFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directories: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleScannedFile {
    pub path: String,
    pub resolved_path: String,
    pub sha256: String,
    pub byte_offset: usize,
    pub byte_len: usize,
}

pub fn handle_list_dirs(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: ListDirsParams = serde_json::from_value(params)
        .map_err(|error| RpcError::invalid_request(format!("invalid fs.list_dirs params: {error}")))?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);

    if params.parent.is_empty() && env.os.is_windows() {
        return RpcResponse::json(ListDirsResult {
            parent: String::new(),
            items: env.drives.clone(),
            truncated: false,
        });
    }

    let resolved = env.resolve_path(&params.parent)?;
    probe_accessible_directory(&resolved)?;

    let mut dirs = Vec::new();
    let entries = fs::read_dir(&resolved).map_err(|error| classify_dir_io_error(&error))?;
    for entry in entries {
        cancel.check()?;
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let is_dir = fs::metadata(&path).map(|m| m.is_dir()).unwrap_or(false);
        if is_dir {
            dirs.push(env.format_path(&path));
        }
    }
    dirs.sort();
    let truncated = dirs.len() > limit;
    if truncated {
        dirs.truncate(limit);
    }
    RpcResponse::json(ListDirsResult {
        parent: env.format_path(&resolved),
        items: dirs,
        truncated,
    })
}

pub fn handle_create_dir(
    env: &HostEnv,
    params: serde_json::Value,
) -> Result<RpcResponse, RpcError> {
    let params: CreateDirParams = serde_json::from_value(params)
        .map_err(|error| RpcError::invalid_request(format!("invalid fs.create_dir params: {error}")))?;
    let resolved = env.resolve_path(&params.path)?;
    let parent = resolved
        .parent()
        .ok_or_else(|| RpcError::new("directory_type", "Cannot create root directory"))?;
    probe_accessible_directory(parent)?;

    if fs::symlink_metadata(&resolved).is_ok() {
        return Err(RpcError::new("already_exists", "Directory already exists"));
    }

    fs::create_dir(&resolved).map_err(|error| match error.kind() {
        std::io::ErrorKind::AlreadyExists => {
            RpcError::new("already_exists", "Directory already exists")
        }
        std::io::ErrorKind::PermissionDenied => RpcError::new(
            "permission",
            "Permission denied: parent requires write and search access",
        ),
        other => {
            let _ = other;
            classify_dir_io_error(&error)
        }
    })?;

    RpcResponse::json(CreateDirResult {
        path: env.format_path(&resolved),
    })
}

pub fn handle_read_file(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: ReadFileParams = serde_json::from_value(params)
        .map_err(|error| RpcError::invalid_request(format!("invalid fs.read_file params: {error}")))?;
    cancel.check()?;
    let max_bytes = params
        .max_bytes
        .unwrap_or(DEFAULT_READ_MAX_BYTES)
        .min(HARD_READ_MAX_BYTES);
    let resolved = env.resolve_path(&params.path)?;

    let sym_meta = match fs::symlink_metadata(&resolved) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if params.allow_missing {
                return RpcResponse::with_binary(
                    ReadFileResult {
                        path: params.path,
                        resolved_path: env.format_path(&resolved),
                        missing: true,
                        size: 0,
                        sha256: "missing".to_owned(),
                    },
                    Vec::new(),
                );
            }
            return Err(RpcError::new("not_found", "File does not exist"));
        }
        Err(error) => return Err(classify_file_io_error(&error)),
    };

    if params.reject_symlink && is_symlink_or_reparse(&sym_meta) {
        return Err(RpcError::new(
            "directory_access",
            "Target file is a symbolic link",
        ));
    }

    let meta = fs::metadata(&resolved).map_err(|error| classify_file_io_error(&error))?;
    if !meta.is_file() {
        return Err(RpcError::new("directory_type", "Target path is not a regular file"));
    }
    if meta.len() as usize > max_bytes {
        return Err(RpcError::new(
            "limit_exceeded",
            format!("File exceeds read limit ({} > {max_bytes})", meta.len()),
        ));
    }

    let bytes = read_bounded(&resolved, max_bytes, params.reject_symlink, cancel)?;
    let sha256 = sha256_hex(&bytes);
    let size = bytes.len();
    RpcResponse::with_binary(
        ReadFileResult {
            path: params.path,
            resolved_path: env.format_path(&resolved),
            missing: false,
            size,
            sha256,
        },
        bytes,
    )
}

pub fn handle_bundle_read(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: BundleReadParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid fs.bundle_read params: {error}"))
    })?;
    if params.files.len() > 512 || params.scans.len() > 128 {
        return Err(RpcError::new(
            "limit_exceeded",
            "fs.bundle_read exceeds item limits",
        ));
    }
    let max_total = params
        .max_total_bytes
        .unwrap_or(DEFAULT_READ_MAX_BYTES)
        .min(HARD_READ_MAX_BYTES);

    let _lock = if params.consistent {
        Some(tx::acquire_read_barrier(env)?)
    } else {
        None
    };

    let mut binary = Vec::new();
    let mut file_entries = Vec::with_capacity(params.files.len());

    for item in params.files {
        cancel.check()?;
        let resolved = env.resolve_path(&item.path)?;
        let resolved_str = env.format_path(&resolved);
        if item.check_ancestors {
            check_anchor_ancestors(env, &item.path)?;
        }
        let max_bytes = item.max_bytes.unwrap_or(max_total).min(max_total);
        match read_bundle_file(&resolved, max_bytes, item.reject_symlink, cancel) {
            Ok(Some(bytes)) => {
                if binary.len().saturating_add(bytes.len()) > max_total {
                    return Err(RpcError::new(
                        "limit_exceeded",
                        "fs.bundle_read exceeded total byte limit",
                    ));
                }
                let sha256 = sha256_hex(&bytes);
                let byte_offset = binary.len();
                let byte_len = bytes.len();
                binary.extend_from_slice(&bytes);
                file_entries.push(BundleFileEntry {
                    key: item.key,
                    path: item.path,
                    resolved_path: resolved_str,
                    status: "ok".to_owned(),
                    sha256,
                    byte_offset,
                    byte_len,
                    error: None,
                });
            }
            Ok(None) => {
                file_entries.push(BundleFileEntry {
                    key: item.key,
                    path: item.path,
                    resolved_path: resolved_str,
                    status: "missing".to_owned(),
                    sha256: "missing".to_owned(),
                    byte_offset: 0,
                    byte_len: 0,
                    error: None,
                });
            }
            Err(FileReadOutcome::TooLarge) => {
                file_entries.push(BundleFileEntry {
                    key: item.key,
                    path: item.path,
                    resolved_path: resolved_str,
                    status: "too_large".to_owned(),
                    sha256: "unsafe".to_owned(),
                    byte_offset: 0,
                    byte_len: 0,
                    error: Some("file exceeds max_bytes".to_owned()),
                });
            }
            Err(FileReadOutcome::Unsafe(msg)) => {
                if item.check_ancestors {
                    return Err(RpcError::new("directory_access", msg));
                }
                file_entries.push(BundleFileEntry {
                    key: item.key,
                    path: item.path,
                    resolved_path: resolved_str,
                    status: "unsafe".to_owned(),
                    sha256: "unsafe".to_owned(),
                    byte_offset: 0,
                    byte_len: 0,
                    error: Some(msg),
                });
            }
            Err(FileReadOutcome::Cancelled) => return Err(RpcError::cancelled()),
            Err(FileReadOutcome::Error(msg)) => {
                if item.check_ancestors {
                    return Err(RpcError::new("directory_access", msg));
                }
                file_entries.push(BundleFileEntry {
                    key: item.key,
                    path: item.path,
                    resolved_path: resolved_str,
                    status: "error".to_owned(),
                    sha256: "unsafe".to_owned(),
                    byte_offset: 0,
                    byte_len: 0,
                    error: Some(msg),
                });
            }
        }
    }

    let mut scan_results = Vec::with_capacity(params.scans.len());
    for scan in params.scans {
        cancel.check()?;
        let mut resolved_root = env.resolve_path(&scan.root)?;
        let resolved_root_str = env.format_path(&resolved_root);
        let max_entries = scan
            .max_entries
            .unwrap_or(DEFAULT_SCAN_MAX_ENTRIES)
            .min(512);
        let max_file_bytes = scan
            .max_file_bytes
            .unwrap_or(DEFAULT_SCAN_MAX_FILE_BYTES)
            .min(max_total);

        if scan.check_ancestors {
            check_anchor_ancestors(env, &scan.root)?;
        }

        let mut directories = Vec::new();
        let contained = if let Some(package) = scan.contain_within.as_deref() {
            let package = env.resolve_path(package)?;
            match (package.canonicalize(), resolved_root.canonicalize()) {
                (Ok(package), Ok(root)) if root.starts_with(&package) => {
                    resolved_root = root;
                    Some(package)
                }
                _ => {
                    scan_results.push(BundleScanResult {
                        key: scan.key, root: scan.root, resolved_root: resolved_root_str,
                        entries: Vec::new(), directories,
                    });
                    continue;
                }
            }
        } else {
            None
        };

        let scanned_paths = match scan.mode {
            ScanMode::SkillMd if scan.include_root_skill => {
                let manifest = resolved_root.join("SKILL.md");
                if manifest.is_file() {
                    vec![manifest]
                } else {
                    scan_skill_md_root(&resolved_root, scan.reject_root_symlink, max_entries, contained.as_deref(), cancel)?
                }
            }
            ScanMode::SkillMd => scan_skill_md_root(&resolved_root, scan.reject_root_symlink, max_entries, None, cancel)?,
            ScanMode::GlobExt => {
                let ext = scan.extension.as_deref().unwrap_or("md");
                if ext.is_empty() || !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return Err(RpcError::invalid_request("invalid scan extension"));
                }
                scan_glob_ext_root(
                    &resolved_root,
                    ext,
                    scan.reject_root_symlink,
                    max_entries,
                    env.os.is_windows(),
                    scan.recursive,
                    cancel,
                )?
            }
            ScanMode::Directories => {
                let paths = list_scan_directories(&resolved_root, max_entries, cancel)?;
                directories = paths.into_iter().map(|path| env.format_path(&path)).collect();
                Vec::new()
            }
        };

        let mut entries = Vec::with_capacity(scanned_paths.len());
        for file_path in scanned_paths {
            cancel.check()?;
            let bytes = match read_bundle_file(&file_path, max_file_bytes, true, cancel) {
                Ok(Some(bytes)) => bytes,
                Ok(None) | Err(FileReadOutcome::TooLarge) => continue,
                Err(FileReadOutcome::Cancelled) => return Err(RpcError::cancelled()),
                Err(FileReadOutcome::Unsafe(msg)) | Err(FileReadOutcome::Error(msg)) => {
                    if scan.mode == ScanMode::SkillMd {
                        return Err(RpcError::new("directory_access", msg));
                    }
                    continue;
                }
            };
            if binary.len().saturating_add(bytes.len()) > max_total {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "fs.bundle_read exceeded total byte limit",
                ));
            }
            let sha256 = sha256_hex(&bytes);
            let byte_offset = binary.len();
            let byte_len = bytes.len();
            binary.extend_from_slice(&bytes);
            let resolved_file_str = env.format_path(&file_path);
            let canonical_path = match file_path.strip_prefix(&resolved_root) {
                Ok(rel) => join_logical_path(&scan.root, rel, env.os.is_windows()),
                Err(_) => resolved_file_str.clone(),
            };
            entries.push(BundleScannedFile {
                path: canonical_path,
                resolved_path: resolved_file_str,
                sha256,
                byte_offset,
                byte_len,
            });
        }

        scan_results.push(BundleScanResult {
            key: scan.key,
            root: scan.root,
            resolved_root: env.format_path(&resolved_root),
            entries,
            directories,
        });
    }

    RpcResponse::with_binary(
        BundleReadResult {
            files: file_entries,
            scans: scan_results,
        },
        binary,
    )
}

fn join_logical_path(root: &str, rel: &Path, is_windows: bool) -> String {
    let sep = if root.starts_with('$') || !is_windows {
        '/'
    } else {
        '\\'
    };
    let trimmed = root.trim_end_matches(['/', '\\']);
    let rel_str = rel
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join(&sep.to_string());
    if rel_str.is_empty() {
        trimmed.to_owned()
    } else {
        format!("{trimmed}{sep}{rel_str}")
    }
}

fn check_anchor_ancestors(env: &HostEnv, raw: &str) -> Result<(), RpcError> {
    let Some((anchor, rest)) = split_anchor_prefix(raw) else {
        return Ok(());
    };
    let base = env.anchor_dir(anchor)?;
    let segments: Vec<&str> = rest
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Ok(());
    }
    // The anchor root itself ($HOME/$APPDATA/$LOCALAPPDATA) may legitimately be a
    // symlink on hosts with relocated home dirs; validate accessibility via metadata,
    // and enforce `is_symlink_or_reparse` strictly on child segments beneath `base`.
    check_anchor_root(base)?;
    let mut current = base.to_path_buf();
    for segment in segments.iter().take(segments.len().saturating_sub(1)) {
        current.push(segment);
        check_existing_traversable_dir(&current)?;
    }
    Ok(())
}

fn check_anchor_root(base: &Path) -> Result<(), RpcError> {
    match fs::symlink_metadata(base) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(RpcError::new(
            "directory_access",
            format!("Anchor directory is not accessible: {error}"),
        )),
        Ok(_) => probe_accessible_directory(base).map_err(|err| {
            RpcError::new(
                "directory_access",
                format!("Anchor directory is not accessible: {}", err.message),
            )
        }),
    }
}

fn check_existing_traversable_dir(dir: &Path) -> Result<(), RpcError> {
    match fs::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(RpcError::new(
            "directory_access",
            format!("Ancestor directory is not accessible: {error}"),
        )),
        Ok(sym_meta) => {
            if is_symlink_or_reparse(&sym_meta) {
                return Err(RpcError::new(
                    "directory_access",
                    "Parent directory is a symbolic link",
                ));
            }
            if !sym_meta.is_dir() {
                return Err(RpcError::new(
                    "directory_access",
                    "Parent path is not a directory",
                ));
            }
            fs::read_dir(dir).map_err(|error| {
                RpcError::new(
                    "directory_access",
                    format!("Parent directory is not readable: {error}"),
                )
            })?;
            Ok(())
        }
    }
}

fn scan_skill_md_root(
    root: &Path,
    reject_root_symlink: bool,
    max_entries: usize,
    contained: Option<&Path>,
    cancel: &CancelToken,
) -> Result<Vec<PathBuf>, RpcError> {
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(RpcError::new("directory_access", format!("Cannot access skills root: {error}"))),
    };
    if reject_root_symlink && is_symlink_or_reparse(&meta) {
        return Err(RpcError::new(
            "directory_access",
            "Skills root directory is a symbolic link",
        ));
    }
    if !meta.is_dir() {
        return Err(RpcError::new(
            "directory_access",
            "Skills root path is not a directory",
        ));
    }

    let entries = fs::read_dir(root).map_err(|error| {
        RpcError::new(
            "directory_access",
            format!("Skills root directory is not readable: {error}"),
        )
    })?;
    let mut subdirs = Vec::new();
    for entry in entries {
        cancel.check()?;
        let entry = entry.map_err(|error| {
            RpcError::new(
                "directory_access",
                format!("Failed reading skills directory entry: {error}"),
            )
        })?;
        let path = entry.path();
        if let Some(package) = contained {
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(canonical) = path.canonicalize() else { continue; };
            if !canonical.starts_with(package) {
                continue;
            }
        }
        let metadata = if contained.is_some() { fs::metadata(&path) } else { fs::symlink_metadata(&path) };
        if let Ok(child_meta) = metadata {
            if child_meta.is_dir() && !is_symlink_or_reparse(&child_meta) {
                subdirs.push(path);
            }
        }
    }
    subdirs.sort();

    let mut found = Vec::new();
    for subdir in subdirs {
        cancel.check()?;
        let candidate = subdir.join("SKILL.md");
        if let Ok(file_meta) = fs::symlink_metadata(&candidate) {
            if !is_symlink_or_reparse(&file_meta) && file_meta.is_file() {
                found.push(candidate);
                if found.len() >= max_entries {
                    break;
                }
            }
        }
    }
    Ok(found)
}

fn scan_glob_ext_root(
    root: &Path,
    extension: &str,
    reject_root_symlink: bool,
    max_entries: usize,
    case_insensitive: bool,
    recursive: bool,
    cancel: &CancelToken,
) -> Result<Vec<PathBuf>, RpcError> {
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(RpcError::new(
                "directory_access",
                format!("Cannot access scan root: {error}"),
            ))
        }
    };
    if reject_root_symlink && is_symlink_or_reparse(&meta) {
        return Err(RpcError::new(
            "directory_access",
            "Scan root directory is a symbolic link",
        ));
    }
    if !meta.is_dir() {
        return Ok(Vec::new());
    }

    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut visited_dirs = 0usize;
    while let Some(dir) = stack.pop() {
        cancel.check()?;
        visited_dirs += 1;
        if visited_dirs > 4096 {
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<PathBuf> = read_dir
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect();
        children.sort();
        let mut subdirs = Vec::new();
        for child in children {
            cancel.check()?;
            let Ok(child_meta) = fs::symlink_metadata(&child) else {
                continue;
            };
            if is_symlink_or_reparse(&child_meta) {
                continue;
            }
            if child_meta.is_dir() && recursive {
                subdirs.push(child);
            } else if child_meta.is_file() {
                let matches_ext = child
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| {
                        if case_insensitive {
                            ext.eq_ignore_ascii_case(extension)
                        } else {
                            ext == extension
                        }
                    });
                if matches_ext {
                    found.push(child);
                    if found.len() >= max_entries {
                        return Ok(found);
                    }
                }
            }
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }
    Ok(found)
}

fn list_scan_directories(root: &Path, limit: usize, cancel: &CancelToken) -> Result<Vec<PathBuf>, RpcError> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(classify_dir_io_error(&error)),
    };
    let mut paths = Vec::new();
    for entry in entries {
        cancel.check()?;
        let entry = entry.map_err(|error| classify_dir_io_error(&error))?;
        if !entry.file_name().to_string_lossy().starts_with('.') && entry.path().is_dir() {
            paths.push(entry.path());
            if paths.len() > limit {
                return Err(RpcError::new("limit_exceeded", "Directory inventory exceeds entry limit"));
            }
        }
    }
    paths.sort();
    Ok(paths)
}

enum FileReadOutcome {
    TooLarge,
    Unsafe(String),
    Cancelled,
    Error(String),
}

fn read_bundle_file(
    path: &Path,
    max_bytes: usize,
    reject_symlink: bool,
    cancel: &CancelToken,
) -> Result<Option<Vec<u8>>, FileReadOutcome> {
    if cancel.is_cancelled() {
        return Err(FileReadOutcome::Cancelled);
    }
    let sym_meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(FileReadOutcome::Error(error.to_string())),
    };
    if reject_symlink && is_symlink_or_reparse(&sym_meta) {
        return Err(FileReadOutcome::Unsafe(
            "File is a symbolic link".to_owned(),
        ));
    }
    let meta = fs::metadata(path).map_err(|error| FileReadOutcome::Error(error.to_string()))?;
    if !meta.is_file() {
        return Err(FileReadOutcome::Unsafe(
            "Path is not a regular file".to_owned(),
        ));
    }
    if meta.len() as usize > max_bytes {
        return Err(FileReadOutcome::TooLarge);
    }
    match read_bounded(path, max_bytes, reject_symlink, cancel) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.code == "cancelled" => Err(FileReadOutcome::Cancelled),
        Err(error) if error.code == "limit_exceeded" => Err(FileReadOutcome::TooLarge),
        Err(error) => Err(FileReadOutcome::Error(error.message)),
    }
}

fn read_bounded(
    path: &Path,
    max_bytes: usize,
    reject_symlink: bool,
    cancel: &CancelToken,
) -> Result<Vec<u8>, RpcError> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    if reject_symlink {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let _ = reject_symlink;
    let mut file = options
        .open(path)
        .map_err(|error| classify_file_io_error(&error))?;
    let mut out = Vec::new();
    let mut buf = [0u8; 65_536];
    loop {
        cancel.check()?;
        let read = file
            .read(&mut buf)
            .map_err(|error| classify_file_io_error(&error))?;
        if read == 0 {
            break;
        }
        if out.len().saturating_add(read) > max_bytes {
            return Err(RpcError::new(
                "limit_exceeded",
                format!("File exceeds read limit ({max_bytes} bytes)"),
            ));
        }
        out.extend_from_slice(&buf[..read]);
    }
    Ok(out)
}

fn classify_file_io_error(error: &std::io::Error) -> RpcError {
    match error.kind() {
        std::io::ErrorKind::NotFound => RpcError::new("not_found", "File does not exist"),
        std::io::ErrorKind::PermissionDenied => {
            RpcError::new("permission", format!("Permission denied: {error}"))
        }
        _ => RpcError::new("directory_access", format!("Cannot read file: {error}")),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    crate::tx::encode_hex(&Sha256::digest(bytes))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn bundle_read_allows_symlinked_home_anchor_but_rejects_symlinked_child_ancestor() {
        let outer = tempfile::tempdir().unwrap();
        let real_home = outer.path().join("real-home");
        fs::create_dir_all(real_home.join(".cliora")).unwrap();
        fs::write(real_home.join(".cliora/library.json"), br#"{"ok":true}"#).unwrap();
        fs::create_dir_all(real_home.join(".codex/skills/s1")).unwrap();
        fs::write(real_home.join(".codex/skills/s1/SKILL.md"), b"# Skill 1\n").unwrap();

        let home_link = outer.path().join("home-link");
        std::os::unix::fs::symlink(&real_home, &home_link).unwrap();

        let env = HostEnv::with_home(home_link.clone());
        let resp = handle_bundle_read(
            &env,
            serde_json::json!({
                "files": [
                    {
                        "key": "lib",
                        "path": "$HOME/.cliora/library.json",
                        "rejectSymlink": true,
                        "checkAncestors": true
                    }
                ],
                "scans": [
                    {
                        "key": "skills",
                        "root": "$HOME/.codex/skills",
                        "mode": "skill_md",
                        "checkAncestors": true
                    }
                ]
            }),
            &CancelToken::new(),
        )
        .unwrap();
        let result: BundleReadResult = serde_json::from_value(resp.meta).unwrap();
        assert_eq!(result.files[0].status, "ok");
        assert_eq!(result.scans[0].entries.len(), 1);

        // Now place a symlink at a child ancestor beneath $HOME -> must be rejected!
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.json"), b"nope").unwrap();
        std::os::unix::fs::symlink(outside.path(), real_home.join(".evil")).unwrap();
        let err = handle_bundle_read(
            &env,
            serde_json::json!({
                "files": [
                    {
                        "key": "escaped",
                        "path": "$HOME/.evil/secret.json",
                        "rejectSymlink": true,
                        "checkAncestors": true
                    }
                ]
            }),
            &CancelToken::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, "directory_access");
    }
}
