//! Shared remote CAS, protected staging/backup and durable per-file receipts.
//! All operations run over the persistent remote agent (`tx.commit`,
//! `tx.list_receipts`, `tx.inspect`, `fs.bundle_read`) with cross-platform file
//! locking and O(1) active/settled receipt archiving. No credentials or file
//! contents leave the remote backup directory in a receipt.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::agent_pool::{self, AgentRpcFailure};
use super::{agent_call, agent_call_rpc, operations, RemoteError, RemoteTarget};

pub use cliora_remote_core::transaction_types::{
    digest, observe, observe_hash, retain_snapshot, snapshot, valid_hash, valid_path, Item,
    Receipt, Versions,
};

fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TxCommitItemSpec {
    path: String,
    expected_before: String,
    remove: bool,
    byte_offset: usize,
    byte_len: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TxCommitParams {
    id: String,
    target_id: String,
    target_revision: i64,
    identity: String,
    items: Vec<TxCommitItemSpec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TxCommitResult {
    receipt: Receipt,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TxListResult {
    receipts: Vec<Receipt>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TxInspectParams {
    id: String,
    target_id: String,
    target_revision: i64,
    identity: String,
    rollback: bool,
    fallback: Option<Receipt>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TxInspectResult {
    receipt: Receipt,
}

/// Read current SHA-256 fingerprints for a batch of remote files through one
/// `fs.bundle_read` RPC. Used by callers and tests that need explicit versions;
/// `commit` validates CAS directly inside the agent's transaction lock without
/// a separate round-trip.
pub fn versions(target: &RemoteTarget, paths: &[String]) -> Result<Versions, RemoteError> {
    if paths.is_empty() {
        return Ok(Versions::new());
    }
    for path in paths {
        if !valid_path(path) {
            return Err(RemoteError::InvalidPath);
        }
    }
    let files: Vec<serde_json::Value> = paths
        .iter()
        .enumerate()
        .map(|(index, path)| {
            serde_json::json!({
                "key": index.to_string(),
                "path": path,
                "rejectSymlink": true,
                "checkAncestors": false,
            })
        })
        .collect();
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "files": files,
            "scans": [],
        }),
        &[],
    )?;
    let parsed: super::BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程文件版本响应无法解析".into()))?;
    if parsed.files.len() != paths.len() {
        return Err(RemoteError::Storage("远程目标不是可安全替换的普通文件，或无法核查版本".into()));
    }
    let mut out = Versions::new();
    for (path, entry) in paths.iter().zip(parsed.files) {
        if !matches!(entry.status.as_str(), "ok" | "missing") || !valid_hash(&entry.sha256) {
            return Err(RemoteError::Storage(
                "远程目标不是可安全替换的普通文件，或无法核查版本".into(),
            ));
        }
        out.insert(path.clone(), entry.sha256);
    }
    Ok(out)
}

/// Atomically commit a set of file replacements and removals through the
/// persistent agent's `tx.commit` RPC. CAS verification runs inside the remote
/// transaction lock with zero extra pre-commit `versions()` round-trip.
pub fn commit(
    target: &RemoteTarget,
    removes: &[String],
    files: &[(String, Vec<u8>)],
) -> Result<(), RemoteError> {
    let mut changes: BTreeMap<String, Option<&[u8]>> =
        removes.iter().map(|p| (p.clone(), None)).collect();
    for (path, bytes) in files {
        changes.insert(path.clone(), Some(bytes.as_slice()));
    }
    if changes.is_empty() {
        return Ok(());
    }
    let total_bytes: usize = changes
        .values()
        .filter_map(|value| value.map(|bytes| bytes.len()))
        .sum();
    if changes.len() > 512 || total_bytes > 16 * 1024 * 1024 {
        return Err(RemoteError::Storage("远程写入超过事务上限".into()));
    }
    for path in changes.keys() {
        if !valid_path(path) {
            return Err(RemoteError::InvalidPath);
        }
    }

    let expected = operations::current()
        .map(|c| c.expected_files())
        .unwrap_or_default();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = operations::target_identity(target);

    let mut binary = Vec::with_capacity(total_bytes);
    let mut item_specs = Vec::with_capacity(changes.len());
    let mut receipt_items = Vec::with_capacity(changes.len());
    for (path, body) in &changes {
        let before = expected
            .get(path)
            .cloned()
            .unwrap_or_else(|| "missing".into());
        if !valid_hash(&before) {
            return Err(RemoteError::Storage(
                "远程文件预期版本无效，请刷新后重试".into(),
            ));
        }
        let (remove, byte_offset, byte_len, after) = match body {
            Some(bytes) => {
                let offset = binary.len();
                binary.extend_from_slice(bytes);
                (false, offset, bytes.len(), digest(bytes))
            }
            None => (true, 0, 0, "missing".into()),
        };
        item_specs.push(TxCommitItemSpec {
            path: path.clone(),
            expected_before: before.clone(),
            remove,
            byte_offset,
            byte_len,
        });
        receipt_items.push(Item {
            path: path.clone(),
            state: "untouched".into(),
            before,
            after,
            observed: None,
        });
    }

    let local_receipt = Receipt {
        id: id.clone(),
        target_id: target.id.clone(),
        target_revision: target.updated_at,
        identity: identity.clone(),
        outcome: "preparing".into(),
        items: receipt_items,
    };

    let params = TxCommitParams {
        id,
        target_id: target.id.clone(),
        target_revision: target.updated_at,
        identity,
        items: item_specs,
    };

    let context = operations::current().unwrap_or_else(|| {
        operations::Context::local(operations::Kind::Write, std::time::Duration::from_secs(40))
    });

    match operations::scoped(context.clone(), || {
        agent_call_rpc(target, "tx.commit", &params, &binary)
    }) {
        Ok(response) => {
            let parsed: TxCommitResult = serde_json::from_value(response.meta)
                .map_err(|_| failure(&local_receipt, true))?;
            if parsed.receipt.outcome == "committed" {
                if let Some(current) = operations::current() {
                    for item in &parsed.receipt.items {
                        current.record_file(&item.path, item.after.clone());
                    }
                    current.accept_persistent_launch();
                }
                Ok(())
            } else {
                Err(failure(&parsed.receipt, false))
            }
        }
        Err(AgentRpcFailure::Rpc(rpc)) => match rpc.code.as_str() {
            "cas_mismatch" => Err(RemoteError::Storage(
                "远程文件版本已变化，请保留草稿并刷新后比较".into(),
            )),
            "unsafe_target" => Err(RemoteError::Storage(
                "远程目标不是可安全替换的普通文件，或无法核查版本".into(),
            )),
            "unsettled_transaction" => Err(RemoteError::Storage(rpc.message)),
            "invalid_path" => Err(RemoteError::InvalidPath),
            "limit_exceeded" => Err(RemoteError::Storage("远程写入超过事务上限".into())),
            "tx_lock_timeout" | "tx_lock_failed" | "tx_conflict" => {
                Err(RemoteError::Storage(rpc.message))
            }
            "cancelled" | "permission" | "directory_access" | "directory_missing"
            | "directory_type" => Err(agent_pool::map_rpc_error(&context, rpc)),
            _ => Err(failure(&local_receipt, true)),
        },
        Err(AgentRpcFailure::Remote(error)) => match error {
            RemoteError::Operation(mut op_failure) if op_failure.outcome == "unknown" => {
                if op_failure.receipt.is_none() {
                    op_failure.receipt = Some(local_receipt);
                }
                Err(RemoteError::Operation(op_failure))
            }
            other => Err(other),
        },
    }
}

fn failure(receipt: &Receipt, unknown: bool) -> RemoteError {
    let context = operations::current().unwrap_or_else(|| {
        operations::Context::local(operations::Kind::Write, std::time::Duration::from_secs(40))
    });
    let RemoteError::Operation(mut failure) = context.failure(
        if unknown { "unknown" } else { "remote_commit" },
        "远程写入未确认完成；请核查持久回执，保留草稿，不要直接重试",
    ) else {
        unreachable!()
    };
    failure.receipt = Some(receipt.clone());
    RemoteError::Operation(failure)
}

pub fn list(target: &RemoteTarget) -> Result<Vec<Receipt>, RemoteError> {
    let response = agent_call(
        target,
        "tx.list_receipts",
        &serde_json::json!({ "targetId": target.id }),
        &[],
    )?;
    let parsed: TxListResult = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程写入回执响应无法解析".into()))?;
    Ok(parsed.receipts)
}

pub fn inspect(
    target: &RemoteTarget,
    id: &str,
    rollback: bool,
    fallback: Option<Receipt>,
) -> Result<Receipt, RemoteError> {
    if !valid_id(id) {
        return Err(RemoteError::InvalidPath);
    }
    let identity = operations::target_identity(target);
    if let Some(value) = &fallback {
        if value.id != id
            || value.target_id != target.id
            || value.target_revision != target.updated_at
            || value.identity != identity
            || value.items.is_empty()
            || value.items.len() > 512
            || value
                .items
                .iter()
                .any(|item| !valid_path(&item.path) || !valid_hash(&item.before) || !valid_hash(&item.after))
        {
            return Err(RemoteError::InvalidPath);
        }
    }
    let params = TxInspectParams {
        id: id.to_owned(),
        target_id: target.id.clone(),
        target_revision: target.updated_at,
        identity,
        rollback,
        fallback,
    };
    let context = operations::current().unwrap_or_else(|| {
        operations::Context::local(
            if rollback {
                operations::Kind::Write
            } else {
                operations::Kind::Read
            },
            std::time::Duration::from_secs(40),
        )
    });
    let response = operations::scoped(context.clone(), || {
        agent_call_rpc(target, "tx.inspect", &params, &[])
    })
    .map_err(|err| match err {
        AgentRpcFailure::Remote(remote) => remote,
        AgentRpcFailure::Rpc(rpc) => match rpc.code.as_str() {
            "not_found" => RemoteError::Storage(
                "Remote journal missing; inspect using the original local receipt".into(),
            ),
            "tx_identity_mismatch" => RemoteError::Storage(
                "写入回执属于另一主机修订，禁止对当前主机执行恢复".into(),
            ),
            "invalid_path" => RemoteError::InvalidPath,
            _ => agent_pool::map_rpc_error(&context, rpc),
        },
    })?;
    let parsed: TxInspectResult = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程核查结果不完整，请保留回执与备份".into()))?;
    if rollback {
        // Rolling back an arbitrary receipt may touch any resource domain on the host.
        super::read_cache::invalidate(&target.id);
        if let Some(current) = operations::current() {
            current.accept_persistent_launch();
        }
    }
    Ok(parsed.receipt)
}

