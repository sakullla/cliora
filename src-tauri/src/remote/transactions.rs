//! Shared remote CAS, protected staging/backup and durable per-file receipts.
//! All operations run over the persistent remote agent (`tx.commit`,
//! `tx.list_receipts`, `tx.inspect`, `fs.bundle_read`) with cross-platform file
//! locking and O(1) active/settled receipt archiving. No credentials or file
//! contents leave the remote backup directory in a receipt.
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::agent_pool::{self, AgentRpcFailure};
use super::{agent_call, agent_call_rpc, operations, valid_remote_path, RemoteError, RemoteTarget};

pub type Versions = BTreeMap<String, String>;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub path: String,
    pub state: String,
    pub before: String,
    pub after: String,
    pub observed: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub target_id: String,
    pub target_revision: i64,
    pub identity: String,
    pub outcome: String,
    pub items: Vec<Item>,
}

fn snapshots() -> &'static Mutex<BTreeMap<String, Versions>> {
    static VALUES: OnceLock<Mutex<BTreeMap<String, Versions>>> = OnceLock::new();
    VALUES.get_or_init(Default::default)
}

pub fn retain_snapshot(context: &operations::Context) {
    let Some(id) = context.request_id() else {
        return;
    };
    let values = context.file_versions();
    if values.is_empty() {
        return;
    }
    let mut all = snapshots().lock().unwrap_or_else(|e| e.into_inner());
    if all.len() >= 512 {
        all.clear();
    }
    all.insert(id, values);
}

pub fn snapshot(id: &str) -> Versions {
    snapshots()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .cloned()
        .unwrap_or_default()
}

pub fn digest(bytes: &[u8]) -> String {
    crate::hex_lower(&Sha256::digest(bytes))
}

pub fn observe(path: &str, bytes: Option<&[u8]>) {
    if let Some(context) = operations::current() {
        context.record_file(
            path,
            bytes.map(digest).unwrap_or_else(|| "missing".into()),
        );
    }
}

pub fn observe_hash(path: &str, hash: &str) {
    if let Some(context) = operations::current() {
        if valid_hash(hash) {
            context.record_file(path, hash.to_owned());
        }
    }
}

pub(crate) fn valid_path(path: &str) -> bool {
    valid_remote_path(path, 4096)
}

pub(crate) fn valid_hash(value: &str) -> bool {
    value == "missing"
        || (value.len() == 64 && value.bytes().all(|v| v.is_ascii_hexdigit()))
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn fixture() -> RemoteTarget {
        RemoteTarget {
            id: "transaction-fixture".into(),
            name: "synthetic".into(),
            host: "fixture.invalid".into(),
            port: 22,
            user: "fixture".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 7,
        }
    }

    #[cfg(unix)]
    fn local_fixture(run: impl FnOnce(&RemoteTarget, &str)) {
        let target = RemoteTarget {
            id: uuid::Uuid::new_v4().to_string(),
            ..fixture()
        };
        super::super::tests::with_local_transport(&target, |home| run(&target, home));
    }

    #[cfg(unix)]
    fn submit(target: &RemoteTarget, files: &[(&str, &[u8])]) -> Result<(), RemoteError> {
        let files: Vec<_> = files
            .iter()
            .map(|(path, bytes)| ((*path).to_owned(), bytes.to_vec()))
            .collect();
        let expected =
            versions(target, &files.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>())
                .unwrap();
        let mut result = Ok(());
        super::super::tests::write_with_versions(target, expected, || {
            result = commit(target, &[], &files)
        });
        result
    }

    #[cfg(unix)]
    #[test]
    fn commit_list_inspect_and_rollback_work_via_persistent_agent_and_archive_settled_receipts() {
        local_fixture(|target, home| {
            std::fs::write(format!("{home}/a"), b"base-a").unwrap();
            std::fs::write(format!("{home}/b"), b"base-b").unwrap();

            submit(target, &[("$HOME/a", b"A-a"), ("$HOME/b", b"A-b")]).unwrap();
            assert_eq!(std::fs::read(format!("{home}/a")).unwrap(), b"A-a");
            assert_eq!(std::fs::read(format!("{home}/b")).unwrap(), b"A-b");

            // Settled receipts are archived immediately under transactions/settled/ so active/ stays empty.
            let active_dir = std::path::Path::new(home).join(".cliora/transactions/active");
            let active_count = std::fs::read_dir(&active_dir)
                .map(|iter| iter.count())
                .unwrap_or(0);
            assert_eq!(active_count, 0, "settled commits leave active/ empty for O(1) barrier");

            let receipts = list(target).unwrap();
            assert_eq!(receipts.len(), 1);
            let first = receipts[0].clone();
            assert_eq!(first.outcome, "committed");

            // Explicit rollback restores both files cleanly.
            let rolled = inspect(target, &first.id, true, None).unwrap();
            assert_eq!(rolled.outcome, "rolled_back");
            assert!(rolled
                .items
                .iter()
                .all(|item| item.state == "rolled_back" && item.observed.as_deref() == Some("before")));
            assert_eq!(std::fs::read(format!("{home}/a")).unwrap(), b"base-a");
            assert_eq!(std::fs::read(format!("{home}/b")).unwrap(), b"base-b");
        });
    }

    #[cfg(unix)]
    #[test]
    fn cas_mismatch_rejects_write_in_single_commit_roundtrip_without_mutating() {
        local_fixture(|target, home| {
            std::fs::write(format!("{home}/a"), b"old-a").unwrap();
            let stale_expected = BTreeMap::from([("$HOME/a".to_owned(), digest(b"different"))]);
            let mut result = Ok(());
            super::super::tests::write_with_versions(target, stale_expected, || {
                result = commit(target, &[], &[("$HOME/a".into(), b"new-a".to_vec())]);
            });
            let error = result.unwrap_err().to_string();
            assert!(error.contains("版本已变化"), "{error}");
            assert_eq!(std::fs::read(format!("{home}/a")).unwrap(), b"old-a");
            assert!(list(target).unwrap().is_empty(), "fast-fail CAS creates no receipt");
        });
    }

    #[cfg(unix)]
    #[test]
    fn terminal_history_inspection_and_conflicting_explicit_restore_do_not_undo_later_writes() {
        for rolled_back in [false, true] {
            local_fixture(|target, home| {
                std::fs::write(format!("{home}/a"), b"base-a").unwrap();
                std::fs::write(format!("{home}/b"), b"base-b").unwrap();
                submit(target, &[("$HOME/a", b"A-a"), ("$HOME/b", b"A-b")]).unwrap();
                let mut a = list(target).unwrap().pop().unwrap();
                if rolled_back {
                    a = inspect(target, &a.id, true, None).unwrap();
                }
                let b_before = versions(target, &["$HOME/b".into()]).unwrap();
                submit(target, &[("$HOME/a", b"later-B")]).unwrap();
                for restore in [false, true] {
                    let observed = inspect(target, &a.id, restore, None).unwrap();
                    assert_eq!(observed.outcome, a.outcome);
                    assert_eq!(observed.items[0].state, a.items[0].state);
                    assert_eq!(observed.items[0].observed.as_deref(), Some("conflict"));
                    assert_eq!(
                        versions(target, &["$HOME/a".into()]).unwrap()["$HOME/a"],
                        digest(b"later-B")
                    );
                    assert_eq!(
                        versions(target, &["$HOME/b".into()]).unwrap(),
                        b_before,
                        "no partial historical restore before discovering another file's drift"
                    );
                }
                submit(target, &[("$HOME/a", b"next-C")]).unwrap();
            });
        }
    }

    #[cfg(unix)]
    #[test]
    fn versions_frames_existing_empty_missing_and_rejects_dir_and_symlink() {
        local_fixture(|target, home| {
            std::fs::write(format!("{home}/existing"), b"body").unwrap();
            std::fs::write(format!("{home}/empty"), b"").unwrap();
            std::fs::create_dir(format!("{home}/directory")).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(format!("{home}/existing"), format!("{home}/link")).unwrap();

            for paths in [
                vec!["$HOME/existing"],
                vec!["$HOME/empty"],
                vec!["$HOME/missing"],
                vec!["$HOME/missing", "$HOME/existing", "$HOME/empty"],
            ] {
                let paths: Vec<_> = paths.into_iter().map(str::to_owned).collect();
                let found = versions(target, &paths).unwrap();
                for path in &paths {
                    assert_eq!(
                        found[path],
                        match path.as_str() {
                            "$HOME/existing" => digest(b"body"),
                            "$HOME/empty" => digest(b""),
                            _ => "missing".into(),
                        }
                    );
                }
                assert_eq!(found.len(), paths.len());
            }
            assert!(versions(target, &["$HOME/directory".into()]).is_err());
            #[cfg(unix)]
            assert!(versions(target, &["$HOME/link".into()]).is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn missing_journal_is_resolved_against_original_versions_via_fallback() {
        for (contents, expected) in [
            ("old", "rolled_back"),
            ("new", "committed"),
            ("external", "recovery_required"),
        ] {
            local_fixture(|target, home| {
                std::fs::write(format!("{home}/a"), contents).unwrap();
                let id = uuid::Uuid::new_v4().to_string();
                let fallback = Receipt {
                    id: id.clone(),
                    target_id: target.id.clone(),
                    target_revision: target.updated_at,
                    identity: operations::target_identity(target),
                    outcome: "preparing".into(),
                    items: vec![Item {
                        path: "$HOME/a".into(),
                        state: "untouched".into(),
                        before: digest(b"old"),
                        after: digest(b"new"),
                        observed: None,
                    }],
                };
                let resolved = inspect(target, &id, false, Some(fallback)).unwrap();
                assert_eq!(resolved.outcome, expected, "{contents}");
            });
        }
    }

    #[test]
    fn path_validator_accepts_posix_windows_and_anchored_paths_and_rejects_traversal() {
        assert!(valid_path("$HOME/.codex/config.toml"));
        assert!(valid_path("$APPDATA/devin/mcp_config.json"));
        assert!(valid_path("$LOCALAPPDATA/kiro-cli/data.db"));
        assert!(valid_path("/srv/my project/AGENTS.md"));
        assert!(valid_path("C:\\Users\\Alice\\My Project\\AGENTS.md"));
        assert!(!valid_path("$HOME/../credentials"));
        assert!(!valid_path("/tmp/a\nb"));
        assert!(!valid_path("C:\\Users\\CON\\file.txt"));
        assert!(!valid_path("\\\\server\\share\\file.txt"));
    }
}
