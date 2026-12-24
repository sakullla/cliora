//! Upload RPCs: `upload.put_batch`, `upload.write_chunk`, `upload.claim_batch`, `upload.recycle`.
//!
//! Preserves all non-overwriting atomic claim semantics:
//! - Stage to unique temporary files (`.cliora-upload-<uuid>`), never overwriting existing files.
//! - Atomically claim final name (`name.ext`, `name-1.ext`, ..., `name-63.ext`), removing temp only after claim.
//! - On partial failure, return every landed path (claimed finals + remaining temp files) in `error.data.landed`.
//! - `upload.recycle` deletes only recorded files (non-recursive) and drops empty immediate parent dirs.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::paths::{is_symlink_or_reparse, path_is_symlink_or_reparse, validate_file_name, HostEnv};
use crate::protocol::{RpcError, RpcResponse};
use crate::sys::{classify_dir_io_error, probe_accessible_directory};

pub const NAME_ATTEMPTS: usize = 64;
pub const TEMP_PREFIX: &str = ".cliora-upload-";
pub const MAX_BATCH_FILES: usize = 512;
pub const MAX_RECYCLE_PATHS: usize = 512;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutBatchParams {
    pub project_path: String,
    pub files: Vec<PutBatchFileSpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutBatchFileSpec {
    pub file_name: String,
    pub byte_offset: usize,
    pub byte_len: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteChunkParams {
    pub project_path: String,
    pub temp_name: String,
    pub offset: u64,
    #[serde(default)]
    pub truncate: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteChunkResult {
    pub remote_temp_path: String,
    pub written: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimBatchParams {
    pub project_path: String,
    pub entries: Vec<ClaimEntrySpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimEntrySpec {
    pub temp_name: String,
    pub file_name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedUpload {
    pub remote_path: String,
    pub local_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBatchResult {
    pub directory: String,
    pub landed: Vec<LandedUpload>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycleParams {
    pub paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycleResult {
    pub removed: usize,
}

pub fn handle_put_batch(
    env: &HostEnv,
    params: serde_json::Value,
    binary: &[u8],
) -> Result<RpcResponse, RpcError> {
    let params: PutBatchParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid upload.put_batch params: {error}"))
    })?;
    if params.files.is_empty() || params.files.len() > MAX_BATCH_FILES {
        return Err(RpcError::invalid_request(
            "upload.put_batch requires between 1 and 512 files",
        ));
    }
    for spec in &params.files {
        validate_file_name(&spec.file_name, env.os)?;
        let end = spec
            .byte_offset
            .checked_add(spec.byte_len)
            .ok_or_else(|| RpcError::invalid_request("file slice overflow"))?;
        if end > binary.len() {
            return Err(RpcError::invalid_request(
                "file slice exceeds request binary payload",
            ));
        }
    }

    let uploads_dir = prepare_uploads_directory(env, &params.project_path)?;
    let mut staged: Vec<(PathBuf, String)> = Vec::with_capacity(params.files.len());
    let mut used_temps: HashSet<String> = HashSet::new();

    for spec in &params.files {
        let temp_name = loop {
            let candidate = format!("{TEMP_PREFIX}{}", Uuid::new_v4().simple());
            if used_temps.insert(candidate.clone()) {
                break candidate;
            }
        };
        let temp_path = uploads_dir.join(&temp_name);
        let slice = &binary[spec.byte_offset..spec.byte_offset + spec.byte_len];
        if let Err(error) = write_new_file(&temp_path, slice) {
            let mut landed: Vec<LandedUpload> = staged
                .iter()
                .map(|(path, name)| LandedUpload {
                    remote_path: env.format_path(path),
                    local_name: name.clone(),
                })
                .collect();
            if fs::symlink_metadata(&temp_path).is_ok() {
                landed.push(LandedUpload {
                    remote_path: env.format_path(&temp_path),
                    local_name: spec.file_name.clone(),
                });
            }
            return Err(RpcError::with_data(
                "upload_stage_failed",
                format!("Failed staging upload {}: {error}", spec.file_name),
                serde_json::json!({ "landed": landed }),
            ));
        }
        staged.push((temp_path, spec.file_name.clone()));
    }

    let claimed = claim_staged_files(env, &uploads_dir, &staged)?;
    RpcResponse::json(UploadBatchResult {
        directory: env.format_path(&uploads_dir),
        landed: claimed,
    })
}

pub fn handle_write_chunk(
    env: &HostEnv,
    params: serde_json::Value,
    binary: &[u8],
) -> Result<RpcResponse, RpcError> {
    let params: WriteChunkParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid upload.write_chunk params: {error}"))
    })?;
    validate_temp_name(&params.temp_name)?;
    let uploads_dir = prepare_uploads_directory(env, &params.project_path)?;
    let temp_path = uploads_dir.join(&params.temp_name);
    if path_is_symlink_or_reparse(&temp_path).map_err(|error| {
        RpcError::new(
            "upload_stage_failed",
            format!("Failed inspecting staged upload file: {error}"),
        )
    })? {
        return Err(RpcError::new(
            "directory_access",
            "Staged upload temp file is a symbolic link",
        ));
    }

    let mut options = OpenOptions::new();
    options.write(true).create(true);
    if params.truncate {
        options.truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&temp_path).map_err(|error| {
        RpcError::new(
            "upload_stage_failed",
            format!("Failed opening staged upload file: {error}"),
        )
    })?;
    file.seek(SeekFrom::Start(params.offset))
        .and_then(|_| file.write_all(binary))
        .map_err(|error| {
            RpcError::new(
                "upload_stage_failed",
                format!("Failed writing upload chunk: {error}"),
            )
        })?;
    RpcResponse::json(WriteChunkResult {
        remote_temp_path: env.format_path(&temp_path),
        written: binary.len(),
    })
}

pub fn handle_claim_batch(
    env: &HostEnv,
    params: serde_json::Value,
) -> Result<RpcResponse, RpcError> {
    let params: ClaimBatchParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid upload.claim_batch params: {error}"))
    })?;
    if params.entries.is_empty() || params.entries.len() > MAX_BATCH_FILES {
        return Err(RpcError::invalid_request(
            "upload.claim_batch requires between 1 and 512 entries",
        ));
    }
    let uploads_dir = prepare_uploads_directory(env, &params.project_path)?;
    let mut staged = Vec::with_capacity(params.entries.len());
    for entry in params.entries {
        validate_temp_name(&entry.temp_name)?;
        validate_file_name(&entry.file_name, env.os)?;
        staged.push((uploads_dir.join(&entry.temp_name), entry.file_name));
    }
    let claimed = claim_staged_files(env, &uploads_dir, &staged)?;
    RpcResponse::json(UploadBatchResult {
        directory: env.format_path(&uploads_dir),
        landed: claimed,
    })
}

pub fn handle_recycle(
    env: &HostEnv,
    params: serde_json::Value,
) -> Result<RpcResponse, RpcError> {
    let params: RecycleParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid upload.recycle params: {error}"))
    })?;
    if params.paths.is_empty() || params.paths.len() > MAX_RECYCLE_PATHS {
        return Err(RpcError::invalid_path(
            "upload.recycle requires between 1 and 512 paths",
        ));
    }

    let mut unique_paths: Vec<PathBuf> = Vec::new();
    let mut parents: Vec<PathBuf> = Vec::new();
    for raw in &params.paths {
        let resolved = env.resolve_recorded_path(raw)?;
        let parent = resolved
            .parent()
            .filter(|parent| parent.as_os_str().len() > 1 && parent.parent().is_some())
            .ok_or_else(|| RpcError::invalid_path("Recorded upload path has invalid parent"))?
            .to_path_buf();
        if !unique_paths.iter().any(|seen| seen == &resolved) {
            unique_paths.push(resolved);
        }
        if !parents.iter().any(|seen| seen == &parent) {
            parents.push(parent);
        }
    }

    let mut removed = 0usize;
    for path in &unique_paths {
        match fs::remove_file(path) {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(RpcError::new(
                    "permission",
                    format!("Failed removing uploaded file {}: {error}", env.format_path(path)),
                ));
            }
        }
    }

    // Drop empty upload directories; ignore non-empty or missing directories.
    for parent in &parents {
        let _ = fs::remove_dir(parent);
    }

    RpcResponse::json(RecycleResult { removed })
}

fn validate_temp_name(temp_name: &str) -> Result<(), RpcError> {
    if !temp_name.starts_with(TEMP_PREFIX) || temp_name.len() > 128 {
        return Err(RpcError::invalid_path("Invalid temporary upload name"));
    }
    let suffix = &temp_name[TEMP_PREFIX.len()..];
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(RpcError::invalid_path("Invalid temporary upload name"));
    }
    Ok(())
}

fn prepare_uploads_directory(env: &HostEnv, project_path: &str) -> Result<PathBuf, RpcError> {
    let project = env.resolve_path(project_path)?;
    probe_accessible_directory(&project)?;

    let cliora_dir = project.join(".cliora");
    ensure_non_symlink_directory(&cliora_dir, ".cliora directory")?;

    let uploads_dir = cliora_dir.join("uploads");
    ensure_non_symlink_directory(&uploads_dir, ".cliora/uploads directory")?;
    Ok(uploads_dir)
}

fn ensure_non_symlink_directory(dir: &Path, label: &str) -> Result<(), RpcError> {
    if path_is_symlink_or_reparse(dir).map_err(|error| classify_dir_io_error(&error))? {
        return Err(RpcError::new(
            "directory_access",
            format!("{label} is a symbolic link"),
        ));
    }
    if let Err(error) = fs::create_dir(dir) {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(classify_dir_io_error(&error));
        }
    }
    let sym_meta = fs::symlink_metadata(dir).map_err(|error| classify_dir_io_error(&error))?;
    if is_symlink_or_reparse(&sym_meta) {
        return Err(RpcError::new(
            "directory_access",
            format!("{label} is a symbolic link"),
        ));
    }
    if !sym_meta.is_dir() {
        return Err(RpcError::new(
            "directory_type",
            format!("{label} is not a directory"),
        ));
    }
    probe_accessible_directory(dir)
}

fn write_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

fn claim_staged_files(
    env: &HostEnv,
    uploads_dir: &Path,
    staged: &[(PathBuf, String)],
) -> Result<Vec<LandedUpload>, RpcError> {
    let mut claimed: Vec<LandedUpload> = Vec::with_capacity(staged.len());
    for (index, (temp_path, file_name)) in staged.iter().enumerate() {
        match claim_single_file(uploads_dir, temp_path, file_name) {
            Ok(final_path) => claimed.push(LandedUpload {
                remote_path: env.format_path(&final_path),
                local_name: file_name.clone(),
            }),
            Err(error) => {
                let mut landed = claimed.clone();
                for (remaining_tmp, remaining_name) in &staged[index..] {
                    landed.push(LandedUpload {
                        remote_path: env.format_path(remaining_tmp),
                        local_name: remaining_name.clone(),
                    });
                }
                return Err(RpcError::with_data(
                    error.code,
                    error.message,
                    serde_json::json!({ "landed": landed }),
                ));
            }
        }
    }
    Ok(claimed)
}

pub fn split_file_name(file_name: &str) -> (&str, Option<&str>) {
    match file_name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, Some(extension)),
        _ => (file_name, None),
    }
}

pub fn claim_candidates(file_name: &str, limit: usize) -> Vec<String> {
    let (stem, extension) = split_file_name(file_name);
    (0..limit)
        .map(|index| match (index, extension) {
            (0, _) => file_name.to_owned(),
            (_, Some(extension)) => format!("{stem}-{index}.{extension}"),
            (_, None) => format!("{stem}-{index}"),
        })
        .collect()
}

fn claim_single_file(
    uploads_dir: &Path,
    temp_path: &Path,
    file_name: &str,
) -> Result<PathBuf, RpcError> {
    let temp_meta = fs::symlink_metadata(temp_path).map_err(|error| {
        RpcError::new(
            "upload_claim_failed",
            format!("Failed inspecting staged upload {file_name}: {error}"),
        )
    })?;
    if is_symlink_or_reparse(&temp_meta) || !temp_meta.is_file() {
        return Err(RpcError::new(
            "directory_access",
            format!("Staged upload temp file for {file_name} is a symbolic link or invalid"),
        ));
    }
    let candidates = claim_candidates(file_name, NAME_ATTEMPTS);
    for candidate in &candidates {
        let dest = uploads_dir.join(candidate);
        match atomic_claim_without_overwrite(temp_path, &dest) {
            Ok(true) => return Ok(dest),
            Ok(false) => continue,
            Err(error) => {
                return Err(RpcError::new(
                    "upload_claim_failed",
                    format!("Failed claiming upload {file_name}: {error}"),
                ));
            }
        }
    }
    Err(RpcError::new(
        "upload_name_taken",
        format!("cliora:upload-name-taken: {file_name}"),
    ))
}

#[cfg(unix)]
fn atomic_claim_without_overwrite(temp_path: &Path, dest: &Path) -> std::io::Result<bool> {
    match fs::hard_link(temp_path, dest) {
        Ok(()) => {
            let _ = fs::remove_file(temp_path);
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn atomic_claim_without_overwrite(temp_path: &Path, dest: &Path) -> std::io::Result<bool> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let src_wide: Vec<u16> = temp_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dest
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Flags = 0 omits MOVEFILE_REPLACE_EXISTING so an existing destination is never overwritten.
    let ok = unsafe { MoveFileExW(src_wide.as_ptr(), dst_wide.as_ptr(), 0) };
    if ok != 0 {
        return Ok(true);
    }
    let error = std::io::Error::last_os_error();
    if error.kind() == std::io::ErrorKind::AlreadyExists
        || error.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32)
    {
        Ok(false)
    } else {
        Err(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_candidates_preserve_extension_and_dotfiles() {
        assert_eq!(
            claim_candidates("shot.png", 3),
            vec!["shot.png", "shot-1.png", "shot-2.png"]
        );
        assert_eq!(
            claim_candidates(".env", 3),
            vec![".env", ".env-1", ".env-2"]
        );
        assert_eq!(
            claim_candidates("README", 2),
            vec!["README", "README-1"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_on_cliora_dir_uploads_dir_and_temp_files() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(home.path().to_path_buf());

        // 1. Symlinked `<project>/.cliora`
        let proj1 = home.path().join("proj1");
        fs::create_dir_all(&proj1).unwrap();
        std::os::unix::fs::symlink(outside.path(), proj1.join(".cliora")).unwrap();
        let err = handle_put_batch(
            &env,
            serde_json::json!({
                "projectPath": proj1.to_string_lossy(),
                "files": [{ "fileName": "a.txt", "byteOffset": 0, "byteLen": 2 }]
            }),
            b"hi",
        )
        .unwrap_err();
        assert_eq!(err.code, "directory_access");

        // 2. Symlinked `<project>/.cliora/uploads`
        let proj2 = home.path().join("proj2");
        fs::create_dir_all(proj2.join(".cliora")).unwrap();
        std::os::unix::fs::symlink(outside.path(), proj2.join(".cliora/uploads")).unwrap();
        let err = handle_put_batch(
            &env,
            serde_json::json!({
                "projectPath": proj2.to_string_lossy(),
                "files": [{ "fileName": "a.txt", "byteOffset": 0, "byteLen": 2 }]
            }),
            b"hi",
        )
        .unwrap_err();
        assert_eq!(err.code, "directory_access");

        // 3. Symlinked chunk temp file in `upload.write_chunk` and `upload.claim_batch`
        let proj3 = home.path().join("proj3");
        let uploads3 = proj3.join(".cliora/uploads");
        fs::create_dir_all(&uploads3).unwrap();
        let victim = outside.path().join("victim.txt");
        fs::write(&victim, b"untouched").unwrap();
        let temp_link = uploads3.join(".cliora-upload-sym01");
        std::os::unix::fs::symlink(&victim, &temp_link).unwrap();

        let err = handle_write_chunk(
            &env,
            serde_json::json!({
                "projectPath": proj3.to_string_lossy(),
                "tempName": ".cliora-upload-sym01",
                "offset": 0,
                "truncate": true
            }),
            b"pwned",
        )
        .unwrap_err();
        assert_eq!(err.code, "directory_access");
        assert_eq!(fs::read(&victim).unwrap(), b"untouched");

        let claim_err = handle_claim_batch(
            &env,
            serde_json::json!({
                "projectPath": proj3.to_string_lossy(),
                "entries": [{ "tempName": ".cliora-upload-sym01", "fileName": "escaped.txt" }]
            }),
        )
        .unwrap_err();
        assert_eq!(claim_err.code, "directory_access");
        assert!(!uploads3.join("escaped.txt").exists());
    }
}
