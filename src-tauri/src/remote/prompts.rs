//! Prompt metadata and idempotency receipts live beside the legacy library on the same host.
//! Both files are observed consistently under the agent's transaction read barrier
//! (`fs.bundle_read` with `consistent: true`) and committed together through `tx.commit`.
use super::*;
use crate::prompts::{
    self, BatchAction, BatchResult, PromptBatch, PromptDocument, PromptPage, PromptQuery,
    PromptUsage, RemotePromptState,
};

const LIBRARY_PATH: &str = "$HOME/.cliora/library.json";
const STATE_PATH: &str = "$HOME/.cliora/prompts-v1.json";

#[derive(Clone, Serialize)]
struct Snapshot {
    items: Vec<crate::library::LibraryItem>,
    state: RemotePromptState,
}

fn read_snapshot(target: &RemoteTarget) -> Result<Snapshot, RemoteError> {
    // The agent holds the transaction read lock and rejects unsettled receipts
    // before reading either file, guaranteeing a consistent pair on POSIX and Windows.
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": true,
            "files": [
                {
                    "key": "library",
                    "path": LIBRARY_PATH,
                    "rejectSymlink": true,
                    "checkAncestors": true,
                },
                {
                    "key": "state",
                    "path": STATE_PATH,
                    "rejectSymlink": true,
                    "checkAncestors": true,
                }
            ],
            "scans": []
        }),
        &[],
    )?;
    let bundle: BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程提示词读取结果不完整".into()))?;
    let library_entry = bundle
        .files
        .iter()
        .find(|entry| entry.key == "library")
        .ok_or_else(|| RemoteError::Storage("远程资料库读取结果不完整".into()))?;
    let state_entry = bundle
        .files
        .iter()
        .find(|entry| entry.key == "state")
        .ok_or_else(|| RemoteError::Storage("远程提示词范围读取结果不完整".into()))?;

    let library_bytes = extract_bundle_file_bytes(library_entry, &response.binary, "远程资料库")?;
    let state_bytes = extract_bundle_file_bytes(state_entry, &response.binary, "远程提示词范围")?;

    transactions::observe(LIBRARY_PATH, library_bytes);
    transactions::observe(STATE_PATH, state_bytes);

    let items: Vec<crate::library::LibraryItem> = match library_bytes {
        None => Vec::new(),
        Some(bytes) => {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| RemoteError::Storage("远程资料库不是有效 UTF-8 内容".into()))?;
            serde_json::from_str(text)
                .map_err(|e| RemoteError::Storage(format!("远程资料库格式无效：{e}")))?
        }
    };
    let state: RemotePromptState = match state_bytes {
        None => RemotePromptState::default(),
        Some(bytes) => {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| RemoteError::Storage("远程提示词范围不是有效 UTF-8 内容".into()))?;
            serde_json::from_str(text)
                .map_err(|e| RemoteError::Storage(format!("远程提示词范围格式无效，未覆盖：{e}")))?
        }
    };
    if state.schema_version != 1 {
        return Err(RemoteError::Storage(
            "远程提示词范围版本不受支持，未覆盖".into(),
        ));
    }
    Ok(Snapshot { items, state })
}

fn extract_bundle_file_bytes<'a>(
    entry: &BundleFileEntry,
    binary: &'a [u8],
    label: &str,
) -> Result<Option<&'a [u8]>, RemoteError> {
    match entry.status.as_str() {
        "missing" => Ok(None),
        "ok" => {
            let end = entry
                .byte_offset
                .checked_add(entry.byte_len)
                .filter(|end| *end <= binary.len())
                .ok_or_else(|| RemoteError::Storage(format!("{label}读取结果不完整")))?;
            Ok(Some(&binary[entry.byte_offset..end]))
        }
        "unsafe" | "error" => Err(RemoteError::Transport {
            stage: "directory_access",
            detail: entry
                .error
                .clone()
                .unwrap_or_else(|| format!("{label}不是可读取的普通文件。")),
        }),
        "too_large" => Err(RemoteError::Storage(format!("{label}超出读取上限"))),
        _ => Err(RemoteError::Storage(format!("{label}读取结果含未知状态"))),
    }
}

fn cached_snapshot(target: &RemoteTarget) -> Result<Snapshot, RemoteError> {
    let owned = target.clone();
    read_cache::read_in_domain(target, read_cache::CacheDomain::Prompts, "prompt_snapshot", false, move || {
        read_snapshot(&owned)
    })
}

fn documents(snapshot: &Snapshot) -> Vec<PromptDocument> {
    snapshot
        .items
        .iter()
        .filter(|item| item.kind == crate::library::LibraryKind::Prompt)
        .map(|item| prompts::remote_document(item, &snapshot.state))
        .collect()
}

pub fn list(target: &RemoteTarget) -> Result<Vec<PromptDocument>, RemoteError> {
    Ok(documents(&cached_snapshot(target)?))
}

pub fn query(
    target: &RemoteTarget,
    query: &PromptQuery,
    usage: &BTreeMap<String, PromptUsage>,
) -> Result<PromptPage, RemoteError> {
    Ok(prompts::query_documents(&list(target)?, usage, query))
}

pub fn get(
    target: &RemoteTarget,
    id: &str,
    version: Option<u64>,
) -> Result<PromptDocument, RemoteError> {
    let snapshot = read_snapshot(target)?;
    let item = documents(&snapshot)
        .into_iter()
        .find(|item| item.id == id)
        .ok_or(RemoteError::NotFound)?;
    if version.is_some_and(|v| v != item.version) {
        return Err(RemoteError::Storage(
            "提示词已更新，请重新选择后预览".into(),
        ));
    }
    Ok(item)
}

pub fn apply_batch(
    target: &RemoteTarget,
    db: &Database,
    batch: &PromptBatch,
) -> Result<BatchResult, RemoteError> {
    prompts::validate_batch(batch).map_err(RemoteError::Storage)?;
    let mut snapshot = read_snapshot(target)?;
    let mut results = Vec::new();
    let mut changed = false;
    for item in &batch.items {
        let key = format!("{}:{}", batch.operation_id, item.item_id);
        match prompts::replay_receipt(item, snapshot.state.receipts.get(&key)) {
            Ok(Some(result)) => {
                results.push(result);
                continue;
            }
            Err(error) => {
                results.push(prompts::remote_failure(item, error));
                continue;
            }
            Ok(None) => {}
        }
        if item.action != BatchAction::Skip {
            if let Err(error) = prompts::validate_draft_scope(db, &item.draft) {
                results.push(prompts::remote_failure(item, error));
                continue;
            }
        }
        match prompts::apply_remote_item(
            &mut snapshot.items,
            &mut snapshot.state,
            &batch.operation_id,
            item,
        ) {
            Ok(result) => {
                changed = true;
                results.push(result);
            }
            Err(error) => results.push(prompts::remote_failure(item, error)),
        }
    }
    // Per-item validation/receipts, one shared-file transaction. A second commit under the
    // same operation would conflict with that operation's immutable original expected_files.
    // No predicted Saved result escapes until the complete file pair actually commits.
    if changed {
        let files = vec![
            (
                LIBRARY_PATH.into(),
                serde_json::to_vec(&snapshot.items)
                    .map_err(|e| RemoteError::Storage(e.to_string()))?,
            ),
            (
                STATE_PATH.into(),
                serde_json::to_vec(&snapshot.state)
                    .map_err(|e| RemoteError::Storage(e.to_string()))?,
            ),
        ];
        apply_upload(target, &prepare_upload(&[], &files)?)?;
        read_cache::invalidate_domains(
            &target.id,
            &[
                read_cache::CacheDomain::Prompts,
                read_cache::CacheDomain::LibraryAndRules,
            ],
        );
    }
    Ok(BatchResult {
        operation_id: batch.operation_id.clone(),
        items: results,
        write_applied: changed,
    })
}

pub fn delete(target: &RemoteTarget, id: &str, version: u64) -> Result<(), RemoteError> {
    let mut snapshot = read_snapshot(target)?;
    let index = snapshot
        .items
        .iter()
        .position(|item| item.id == id && item.kind == crate::library::LibraryKind::Prompt)
        .ok_or(RemoteError::NotFound)?;
    if snapshot.items[index].version != version {
        return Err(RemoteError::Storage(
            "提示词版本已变化，请刷新后重试".into(),
        ));
    }
    snapshot.items.remove(index);
    snapshot.state.metadata.remove(id);
    let files = vec![
        (
            LIBRARY_PATH.into(),
            serde_json::to_vec(&snapshot.items)
                .map_err(|e| RemoteError::Storage(e.to_string()))?,
        ),
        (
            STATE_PATH.into(),
            serde_json::to_vec(&snapshot.state)
                .map_err(|e| RemoteError::Storage(e.to_string()))?,
        ),
    ];
    apply_upload(target, &prepare_upload(&[], &files)?)?;
    read_cache::invalidate_domains(
        &target.id,
        &[
            read_cache::CacheDomain::Prompts,
            read_cache::CacheDomain::LibraryAndRules,
        ],
    );
    Ok(())
}

pub fn namespace(target: &RemoteTarget) -> String {
    format!(
        "remote:{}:{}:{}:{}",
        target.id, target.host, target.port, target.user
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use base64::Engine;

    fn read_target() -> RemoteTarget {
        RemoteTarget {
            id: Uuid::new_v4().to_string(),
            name: "fixture".into(),
            host: "fixture.invalid".into(),
            port: 22,
            user: "fixture".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn interrupted_pair(home: &str) -> (std::path::PathBuf, RemotePromptState) {
        let root = std::path::Path::new(home).join(".cliora");
        let tx_id = Uuid::new_v4().to_string();
        let tx = root.join("transactions").join("active").join(&tx_id);
        std::fs::create_dir_all(&tx).unwrap();
        let item = crate::library::LibraryItem {
            id: "project-prompt".into(),
            kind: crate::library::LibraryKind::Prompt,
            title: "Project only".into(),
            body: "private project instructions".into(),
            category: String::new(),
            project_id: None,
            version: 1,
            updated_at: 1,
        };
        let mut state = RemotePromptState::default();
        state.metadata.insert(
            item.id.clone(),
            crate::prompts::PromptMetadata {
                scope: crate::prompts::PromptScope::Workspace {
                    workspace_id: "workspace".into(),
                },
                tags: vec![],
            },
        );
        // The first destination has been replaced, but metadata still has the old value.
        std::fs::write(
            root.join("library.json"),
            serde_json::to_vec(&vec![item]).unwrap(),
        )
        .unwrap();
        std::fs::write(
            root.join("prompts-v1.json"),
            serde_json::to_vec(&RemotePromptState::default()).unwrap(),
        )
        .unwrap();
        let receipt = tx.join("receipt");
        std::fs::write(
            &receipt,
            format!(
                "cliora-tx-v1\n{tx_id}\nfixture\n1\ncommitting\n{}\tmissing\t{}\tapplying\n",
                base64::engine::general_purpose::STANDARD.encode(LIBRARY_PATH),
                "a".repeat(64)
            ),
        )
        .unwrap();
        (receipt, state)
    }

}
