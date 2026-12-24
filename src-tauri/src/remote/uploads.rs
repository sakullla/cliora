//! Upload local regular files into a remote project's `.cliora/uploads/`
//! over the persistent remote agent (`upload.write_chunk`,
//! `upload.claim_batch`, `upload.recycle`).
//!
//! Chunks stage bytes at known offsets before one `upload.claim_batch` RPC
//! publishes their final names. A dropped staging frame can be rewritten at
//! the same offsets without publishing duplicate files.
//! An existing remote file is never overwritten, colliding names grow `-1`,
//! `-2`, ... up to 64 attempts, and failures report every remote path already
//! landed so callers record them for session-end cleanup.

use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::agent_bootstrap;
use super::agent_pool::{self, AgentRpcFailure};
use super::{
    agent_call, agent_call_rpc, is_windows_drive_path, join_remote_path, operations,
    valid_remote_path, valid_text, validate_target, RemoteError, RemoteTarget,
};

/// Uploads can be far larger and slower than interactive commands, so the
/// transport waits up to 600 seconds; the operations request carries its own
/// deadline and a write is never replayed automatically.
const UPLOAD_DEADLINE: Duration = Duration::from_secs(600);
const TEMP_PREFIX: &str = ".cliora-upload-";
/// Chunk size used by `upload.write_chunk` when streaming large files.
const CHUNK_BYTES: usize = 8 * 1024 * 1024;
const SMALL_CHUNK_BYTES: usize = 16 * 1024;
const MAX_BATCH_FILES: usize = 512;

/// One remote name this application landed in the uploads directory: a claimed
/// final name, or a leftover of a failed attempt (a temporary name that was
/// never claimed, or a final name claimed before a later file in the same
/// request failed).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedUpload {
    pub remote_path: String,
    pub local_name: String,
}

/// A failed whole-request upload together with every remote path the attempt
/// already landed. Callers record the landed paths like successful ones so
/// session-end cleanup also covers failure residue instead of rolling back.
#[derive(Debug)]
pub struct UploadFailure {
    pub error: RemoteError,
    pub landed: Vec<LandedUpload>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteChunkParams {
    project_path: String,
    temp_name: String,
    offset: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteChunkResult {
    remote_temp_path: String,
    written: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimBatchParams {
    project_path: String,
    entries: Vec<ClaimEntrySpec>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimEntrySpec {
    temp_name: String,
    file_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadBatchResult {
    landed: Vec<LandedUpload>,
}

/// Upload the given local files into `<project_path>/.cliora/uploads/` and
/// return the claimed absolute remote paths in input order. Any failed file
/// fails the whole request; local paths that are directories or unreadable
/// are rejected before any remote connection is opened.
pub fn upload_files(
    target: &RemoteTarget,
    project_path: &str,
    local_paths: &[String],
) -> Result<Vec<String>, RemoteError> {
    upload_files_tracked(target, project_path, local_paths)
        .map(|files| files.into_iter().map(|file| file.remote_path).collect())
        .map_err(|failure| failure.error)
}

/// [`upload_files`] with landing visibility: success returns one entry per
/// claimed final name; failure returns the error plus every remote path this
/// attempt may have already landed.
pub fn upload_files_tracked(
    target: &RemoteTarget,
    project_path: &str,
    local_paths: &[String],
) -> Result<Vec<LandedUpload>, UploadFailure> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Write, UPLOAD_DEADLINE));
    operations::scoped(context, || {
        upload_files_tracked_inner(target, project_path, local_paths)
    })
}

fn upload_files_tracked_inner(
    target: &RemoteTarget,
    project_path: &str,
    local_paths: &[String],
) -> Result<Vec<LandedUpload>, UploadFailure> {
    let none_landed = |error: RemoteError| UploadFailure {
        error,
        landed: Vec::new(),
    };
    validate_target(target).map_err(none_landed)?;
    if local_paths.is_empty() {
        return Err(none_landed(RemoteError::Storage(
            "请至少选择一个要上传的文件".into(),
        )));
    }
    if local_paths.len() > MAX_BATCH_FILES {
        return Err(none_landed(RemoteError::Storage(
            "单次上传文件数超出上限".into(),
        )));
    }
    let _directory = upload_directory(project_path).map_err(none_landed)?;

    let mut checked = Vec::with_capacity(local_paths.len());
    for local_path in local_paths {
        let (file_name, size) = precheck_local_file(local_path).map_err(none_landed)?;
        checked.push((local_path.clone(), file_name, size));
    }
    upload_chunked_batch(target, project_path, &checked)
}

fn extract_rpc_landed(rpc: &super::agent_protocol::RpcError) -> Vec<LandedUpload> {
    rpc.data
        .as_ref()
        .and_then(|data| data.get("landed"))
        .and_then(|value| serde_json::from_value::<Vec<LandedUpload>>(value.clone()).ok())
        .unwrap_or_default()
}

fn map_upload_failure(
    err: AgentRpcFailure,
    fallback_landed: Vec<LandedUpload>,
) -> UploadFailure {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Write, UPLOAD_DEADLINE));
    match err {
        AgentRpcFailure::Remote(error) => UploadFailure {
            error,
            landed: fallback_landed,
        },
        AgentRpcFailure::Rpc(rpc) => {
            let landed = {
                let reported = extract_rpc_landed(&rpc);
                if reported.is_empty() {
                    fallback_landed
                } else {
                    reported
                }
            };
            let error = match rpc.code.as_str() {
                "upload_name_taken" => context.failure(
                    "remote_command",
                    &format!("上传目标文件名冲突次数过多：{}", rpc.message),
                ),
                "upload_stage_failed" | "upload_claim_failed" => {
                    context.failure("remote_command", &rpc.message)
                }
                _ => agent_pool::map_rpc_error(&context, rpc),
            };
            UploadFailure { error, landed }
        }
    }
}

fn staging_connection_lost(failure: &AgentRpcFailure) -> bool {
    matches!(failure, AgentRpcFailure::Remote(RemoteError::Operation(failure)) if failure.reason == "connect")
}

fn write_staging_chunk(
    target: &RemoteTarget,
    params: &WriteChunkParams,
    bytes: &[u8],
) -> Result<WriteChunkResult, AgentRpcFailure> {
    let response = agent_call_rpc(target, "upload.write_chunk", params, bytes)?;
    let result: WriteChunkResult = serde_json::from_value(response.meta).map_err(|_| {
        AgentRpcFailure::Remote(RemoteError::Storage("无法确认远程文件分段写入结果".into()))
    })?;
    if result.written != bytes.len() {
        return Err(AgentRpcFailure::Remote(RemoteError::Storage("远程文件分段写入不完整".into())));
    }
    Ok(result)
}

fn retry_staging_chunk(
    target: &RemoteTarget,
    params: &WriteChunkParams,
    bytes: &[u8],
) -> Result<WriteChunkResult, AgentRpcFailure> {
    match write_staging_chunk(target, params, bytes) {
        Err(error) if staging_connection_lost(&error) => write_staging_chunk(target, params, bytes),
        result => result,
    }
}

fn stage_bytes(
    target: &RemoteTarget,
    params: &WriteChunkParams,
    bytes: &[u8],
    chunk_size: &mut usize,
) -> Result<WriteChunkResult, AgentRpcFailure> {
    if bytes.len() <= SMALL_CHUNK_BYTES {
        return retry_staging_chunk(target, params, bytes);
    }
    match write_staging_chunk(target, params, bytes) {
        Err(error) if staging_connection_lost(&error) => {
            // This UUID belongs to the attempt. Rewriting exactly the same
            // ranges is safe whether or not the first write reached the host.
            *chunk_size = SMALL_CHUNK_BYTES;
            let mut resumed = WriteChunkParams {
                offset: params.offset,
                project_path: params.project_path.clone(),
                temp_name: params.temp_name.clone(),
            };
            let mut result = retry_staging_chunk(target, &resumed, &bytes[..SMALL_CHUNK_BYTES])?;
            for part in bytes[SMALL_CHUNK_BYTES..].chunks(SMALL_CHUNK_BYTES) {
                resumed.offset += result.written as u64;
                result = retry_staging_chunk(target, &resumed, part)?;
            }
            Ok(result)
        }
        result => result,
    }
}

fn upload_chunked_batch(
    target: &RemoteTarget,
    project_path: &str,
    entries: &[(String, String, u64)],
) -> Result<Vec<LandedUpload>, UploadFailure> {
    let mut temp_names: HashSet<String> = HashSet::new();
    let mut staged: Vec<LandedUpload> = Vec::new();
    let mut claim_entries: Vec<ClaimEntrySpec> = Vec::with_capacity(entries.len());
    let directory = upload_directory(project_path).map_err(|error| UploadFailure {
        error,
        landed: Vec::new(),
    })?;

    let mut chunk_size = if agent_bootstrap::prefers_small_upload_chunks(target) { SMALL_CHUNK_BYTES } else { CHUNK_BYTES };
    for (local_path, file_name, size) in entries {
        let temp_name = loop {
            let candidate = format!("{TEMP_PREFIX}{}", Uuid::new_v4().simple());
            if temp_names.insert(candidate.clone()) {
                break candidate;
            }
        };
        let mut file = std::fs::File::open(local_path).map_err(|_| UploadFailure {
            error: RemoteError::Storage(format!("本地文件不可读：{local_path}")),
            landed: staged.clone(),
        })?;

        let mut offset = 0u64;
        let mut buf = vec![0u8; usize::try_from(*size).unwrap_or(usize::MAX).clamp(1, chunk_size)];
        let mut remote_temp_path = join_remote_path(&directory, &temp_name);
        let mut first_chunk = true;
        loop {
            let limit = buf.len().min(chunk_size);
            let read = file.read(&mut buf[..limit]).map_err(|_| UploadFailure {
                error: RemoteError::Storage(format!("读取本地文件失败：{local_path}")),
                landed: staged.clone(),
            })?;
            if read == 0 && !first_chunk {
                break;
            }
            let params = WriteChunkParams {
                project_path: project_path.to_owned(),
                temp_name: temp_name.clone(),
                offset,
            };
            let mut conservative = staged.clone();
            conservative.push(LandedUpload {
                remote_path: remote_temp_path.clone(),
                local_name: file_name.clone(),
            });
            let written = stage_bytes(target, &params, &buf[..read], &mut chunk_size)
                .map_err(|err| map_upload_failure(err, conservative))?;
            remote_temp_path = written.remote_temp_path;
            if first_chunk {
                staged.push(LandedUpload {
                    remote_path: remote_temp_path.clone(),
                    local_name: file_name.clone(),
                });
                first_chunk = false;
            }
            offset = offset.saturating_add(read as u64);
            if read == 0 {
                break;
            }
        }
        claim_entries.push(ClaimEntrySpec {
            temp_name,
            file_name: file_name.clone(),
        });
    }

    let claim_params = ClaimBatchParams {
        project_path: project_path.to_owned(),
        entries: claim_entries,
    };
    let response = agent_call_rpc(target, "upload.claim_batch", &claim_params, &[])
        .map_err(|err| map_upload_failure(err, staged.clone()))?;
    let result: UploadBatchResult = serde_json::from_value(response.meta).map_err(|_| UploadFailure {
        error: RemoteError::Storage("远程上传认领响应无法解析".into()),
        landed: staged,
    })?;
    Ok(result.landed)
}

/// Remote directory receiving session uploads: `<project_path>/.cliora/uploads`
/// (or `<project_path>\.cliora\uploads` for Windows drive paths).
pub fn upload_directory(project_path: &str) -> Result<String, RemoteError> {
    if !valid_remote_path(project_path, 4096)
        || project_path.starts_with('~')
        || project_path.starts_with('$')
    {
        return Err(RemoteError::InvalidPath);
    }
    Ok(join_remote_path(project_path, ".cliora/uploads"))
}

/// Reject directories, unreadable files and unusable names locally, before any
/// remote connection is opened, so the UI can report a precise reason.
fn precheck_local_file(local_path: &str) -> Result<(String, u64), RemoteError> {
    if !valid_text(local_path, 32_000) {
        return Err(RemoteError::Storage("本地文件路径无效".into()));
    }
    let metadata = match std::fs::metadata(local_path) {
        Ok(metadata) => metadata,
        Err(_) => {
            return Err(RemoteError::Storage(format!(
                "无法读取本地文件（不存在或不可访问）：{local_path}"
            )))
        }
    };
    if metadata.is_dir() {
        return Err(RemoteError::Storage(format!(
            "本地路径是目录，仅支持上传文件：{local_path}"
        )));
    }
    if !metadata.is_file() {
        return Err(RemoteError::Storage(format!(
            "本地路径不是普通文件：{local_path}"
        )));
    }
    if std::fs::File::open(local_path).is_err() {
        return Err(RemoteError::Storage(format!("本地文件不可读：{local_path}")));
    }
    match Path::new(local_path).file_name() {
        Some(name) => {
            let name = name.to_string_lossy().into_owned();
            if !valid_text(&name, 255) || name.contains('/') || name.contains('\\') {
                return Err(RemoteError::Storage(format!(
                    "本地文件名无效：{local_path}"
                )));
            }
            Ok((name, metadata.len()))
        }
        None => Err(RemoteError::Storage(format!(
            "本地文件名无效：{local_path}"
        ))),
    }
}

fn validate_recorded_path(path: &str) -> Result<(), RemoteError> {
    if !valid_remote_path(path, 8192) || path.starts_with('$') {
        return Err(RemoteError::InvalidPath);
    }
    // Reject root-level paths like `/file.txt` or `C:\file.txt`.
    let has_parent = if is_windows_drive_path(path) {
        let rest = path[3..].trim_matches(['\\', '/']);
        rest.contains(['\\', '/'])
    } else {
        match path.rsplit_once('/') {
            Some(("", _)) | None => false,
            Some((parent, _)) => !parent.is_empty(),
        }
    };
    if !has_parent {
        return Err(RemoteError::InvalidPath);
    }
    Ok(())
}

/// Recover one session's recorded uploads on the remote side via `upload.recycle`.
/// Any RPC failure aborts before the SQLite rows are removed, leaving them
/// pending for the next recovery attempt.
pub fn recycle_session_files(target: &RemoteTarget, paths: &[String]) -> Result<(), RemoteError> {
    validate_target(target)?;
    if paths.is_empty() {
        return Ok(());
    }
    let mut unique: Vec<String> = Vec::with_capacity(paths.len());
    for path in paths {
        validate_recorded_path(path)?;
        if !unique.iter().any(|seen| seen == path) {
            unique.push(path.clone());
        }
    }
    for chunk in unique.chunks(MAX_BATCH_FILES) {
        agent_call(
            target,
            "upload.recycle",
            &serde_json::json!({ "paths": chunk }),
            &[],
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "../../../src-tauri/tests/uploads/uploads.rs"]
mod tests;
