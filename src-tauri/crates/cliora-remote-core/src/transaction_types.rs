//! Shared remote transaction receipt and file-version snapshot types.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{operations, valid_remote_path};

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
    cliora_core::hex_lower(&Sha256::digest(bytes))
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

pub fn valid_path(path: &str) -> bool {
    valid_remote_path(path, 4096)
}

pub fn valid_hash(value: &str) -> bool {
    value == "missing"
        || (value.len() == 64 && value.bytes().all(|v| v.is_ascii_hexdigit()))
}
