//! Transactional remote file writes with cross-platform file locking,
//! CAS verification, durable `cliora-tx-v1` journals, rollback/inspection,
//! and O(1) `active/` + `settled/` (max 32) receipt archival.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::paths::{is_symlink_or_reparse, path_is_symlink_or_reparse, HostEnv};
use crate::protocol::{RpcError, RpcResponse, MAX_RPC_JSON_LEN};
use crate::server::CancelToken;

pub const MAX_TX_ITEMS: usize = 512;
pub const MAX_TX_BYTES: usize = 16 * 1024 * 1024;
/// Raw on-disk receipt bytes cap; serialized JSON is additionally checked against `MAX_RPC_JSON_LEN`.
pub const MAX_LIST_BYTES: usize = 1024 * 1024;
pub const MAX_SETTLED_RECEIPTS: usize = 32;
pub const LOCK_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxItem {
    pub path: String,
    pub state: String,
    pub before: String,
    pub after: String,
    pub observed: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxReceipt {
    pub id: String,
    pub target_id: String,
    pub target_revision: i64,
    pub identity: String,
    pub outcome: String,
    pub items: Vec<TxItem>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxCommitParams {
    #[serde(default)]
    pub id: Option<String>,
    pub target_id: String,
    pub target_revision: i64,
    pub identity: String,
    pub items: Vec<TxCommitItemSpec>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxCommitItemSpec {
    pub path: String,
    pub expected_before: String,
    #[serde(default)]
    pub remove: bool,
    #[serde(default)]
    pub byte_offset: usize,
    #[serde(default)]
    pub byte_len: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxCommitResult {
    pub receipt: TxReceipt,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxListParams {
    #[serde(default)]
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxListResult {
    pub receipts: Vec<TxReceipt>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxInspectParams {
    pub id: String,
    pub target_id: String,
    pub target_revision: i64,
    pub identity: String,
    #[serde(default)]
    pub rollback: bool,
    #[serde(default)]
    pub fallback: Option<TxReceipt>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxInspectResult {
    pub receipt: TxReceipt,
}

#[cfg(test)]
#[derive(Clone, Debug, Default)]
pub struct FaultHooks {
    pub fail_backup_index: Option<usize>,
    pub fail_replace_index: Option<usize>,
    pub fail_restore_index: Option<usize>,
    pub external_modify_before_replace_index: Option<(usize, String, Vec<u8>)>,
    pub external_modify_during_replace_fail: Option<(usize, String, Vec<u8>)>,
    pub fail_journal_write: bool,
    pub abort_after_apply_index: Option<usize>,
}

#[cfg(not(test))]
#[derive(Clone, Debug, Default)]
struct FaultHooks {}

fn default_fault_hooks() -> FaultHooks {
    FaultHooks::default()
}

pub struct TxLockGuard {
    _file: File,
    pub tx_root: PathBuf,
    pub active_dir: PathBuf,
    pub settled_dir: PathBuf,
}

#[cfg(unix)]
impl Drop for TxLockGuard {
    fn drop(&mut self) {
        use std::os::unix::io::AsRawFd;
        unsafe {
            libc::flock(self._file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

#[cfg(windows)]
impl Drop for TxLockGuard {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
        use windows_sys::Win32::System::IO::OVERLAPPED;
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        unsafe {
            UnlockFileEx(self._file.as_raw_handle(), 0, u32::MAX, u32::MAX, &mut overlapped);
        }
    }
}

/// Acquires the exclusive transaction store lock and verifies there are no
/// unsettled receipts (O(1) steady state via `active/`). Used by consistent
/// multi-file reads (`fs.bundle_read { consistent: true }`).
pub fn acquire_read_barrier(env: &HostEnv) -> Result<TxLockGuard, RpcError> {
    let guard = lock_store(env)?;
    require_settled(&guard)?;
    Ok(guard)
}

pub fn handle_commit(
    env: &HostEnv,
    params: serde_json::Value,
    binary: &[u8],
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: TxCommitParams = serde_json::from_value(params)
        .map_err(|error| RpcError::invalid_request(format!("invalid tx.commit params: {error}")))?;
    let receipt = commit_with_hooks(env, params, binary, cancel, &default_fault_hooks())?;
    RpcResponse::json(TxCommitResult { receipt })
}

pub fn handle_list_receipts(
    env: &HostEnv,
    params: serde_json::Value,
) -> Result<RpcResponse, RpcError> {
    let params: TxListParams = if params.is_null() {
        TxListParams::default()
    } else {
        serde_json::from_value(params).map_err(|error| {
            RpcError::invalid_request(format!("invalid tx.list_receipts params: {error}"))
        })?
    };
    let receipts = list_receipts(env, params.target_id.as_deref().unwrap_or(""))?;
    let result = TxListResult { receipts };
    let encoded_len = serde_json::to_vec(&result)
        .map_err(|error| RpcError::new("internal", error.to_string()))?
        .len();
    if encoded_len > MAX_RPC_JSON_LEN {
        return Err(RpcError::new(
            "limit_exceeded",
            "远程写入回执超出读取上限",
        ));
    }
    RpcResponse::json(result)
}

pub fn handle_inspect(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: TxInspectParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid tx.inspect params: {error}"))
    })?;
    let receipt = inspect_with_hooks(env, params, cancel, &default_fault_hooks())?;
    RpcResponse::json(TxInspectResult { receipt })
}

pub fn valid_hash(value: &str) -> bool {
    value == "missing" || (value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok()
}

pub fn is_terminal_outcome(outcome: &str) -> bool {
    matches!(
        outcome,
        "committed" | "rolled_back" | "conflict_before_commit" | "prepare_failed"
    )
}

pub fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn digest_hex(bytes: &[u8]) -> String {
    encode_hex(&Sha256::digest(bytes))
}

pub fn fingerprint(path: &Path) -> Result<String, RpcError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok("missing".to_owned()),
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed reading metadata for {}: {error}", path.display()),
            ))
        }
    };
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Ok("unsafe".to_owned());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(path).map_err(|error| {
        RpcError::new(
            "tx_io_error",
            format!("Failed opening {} for hashing: {error}", path.display()),
        )
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let read = std::io::Read::read(&mut file, &mut buf).map_err(|error| {
            RpcError::new(
                "tx_io_error",
                format!("Failed hashing {}: {error}", path.display()),
            )
        })?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(encode_hex(&hasher.finalize()))
}

fn owned_restore(path: &Path, expected_hash: &str) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current_uid = unsafe { libc::geteuid() };
        if meta.uid() != current_uid || meta.nlink() != 1 {
            return false;
        }
    }
    fingerprint(path).is_ok_and(|actual| actual == expected_hash)
}

fn lock_store(env: &HostEnv) -> Result<TxLockGuard, RpcError> {
    let cliora_dir = env.cliora_root();
    let tx_root = cliora_dir.join("transactions");
    let active_dir = tx_root.join("active");
    let settled_dir = tx_root.join("settled");

    for dir in [&cliora_dir, &tx_root, &active_dir, &settled_dir] {
        if path_is_symlink_or_reparse(dir).unwrap_or(true) {
            return Err(RpcError::new(
                "permission",
                format!("Transaction directory is a symbolic link: {}", dir.display()),
            ));
        }
        fs::create_dir_all(dir).map_err(|error| {
            RpcError::new(
                "permission",
                format!("Failed creating transaction directory {}: {error}", dir.display()),
            )
        })?;
        set_private_dir_mode(dir)?;
    }

    let lock_path = tx_root.join("lock");
    if path_is_symlink_or_reparse(&lock_path).unwrap_or(true) {
        return Err(RpcError::new(
            "permission",
            "Transaction lock file is a symbolic link",
        ));
    }

    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(&lock_path).map_err(|error| {
        RpcError::new(
            "permission",
            format!("Failed opening transaction lock: {error}"),
        )
    })?;

    acquire_file_lock(&file, LOCK_TIMEOUT)?;

    Ok(TxLockGuard {
        _file: file,
        tx_root,
        active_dir,
        settled_dir,
    })
}

#[cfg(unix)]
fn acquire_file_lock(file: &File, timeout: Duration) -> Result<(), RpcError> {
    use std::os::unix::io::AsRawFd;
    let deadline = Instant::now() + timeout;
    let fd = file.as_raw_fd();
    loop {
        let rc = unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EWOULDBLOCK) && err.raw_os_error() != Some(libc::EAGAIN)
        {
            return Err(RpcError::new(
                "tx_lock_failed",
                format!("Failed acquiring transaction lock: {err}"),
            ));
        }
        if Instant::now() >= deadline {
            return Err(RpcError::new(
                "tx_lock_timeout",
                "Timed out waiting for remote transaction lock",
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(windows)]
fn acquire_file_lock(file: &File, timeout: Duration) -> Result<(), RpcError> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION;
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let deadline = Instant::now() + timeout;
    let handle = file.as_raw_handle();
    loop {
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            LockFileEx(
                handle,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                u32::MAX,
                u32::MAX,
                &mut overlapped,
            )
        };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_LOCK_VIOLATION as i32) {
            return Err(RpcError::new(
                "tx_lock_failed",
                format!("Failed acquiring Windows transaction lock: {err}"),
            ));
        }
        if Instant::now() >= deadline {
            return Err(RpcError::new(
                "tx_lock_timeout",
                "Timed out waiting for remote transaction lock",
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Migrates any legacy `<transactions>/<uuid>/receipt` directories into
/// `settled/` or `active/`. Runs in O(1) once migrated because `transactions/`
/// then holds only `active`, `settled`, and `lock`.
fn migrate_legacy_receipts(guard: &TxLockGuard) -> Result<bool, RpcError> {
    let entries = fs::read_dir(&guard.tx_root).map_err(|error| {
        RpcError::new(
            "tx_io_error",
            format!("Failed reading transactions directory: {error}"),
        )
    })?;
    let mut moved_to_settled = false;
    let mut has_unclassified_legacy = false;

    for entry in entries {
        let entry = entry.map_err(|error| {
            RpcError::new(
                "tx_io_error",
                format!("Failed reading transactions directory entry: {error}"),
            )
        })?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(name_str.as_ref(), "active" | "settled" | "lock") {
            continue;
        }
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => {
                has_unclassified_legacy = true;
                continue;
            }
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            has_unclassified_legacy = true;
            continue;
        }
        let receipt_path = path.join("receipt");
        let outcome = read_receipt_outcome(&receipt_path);
        let destination = match outcome.as_deref() {
            Some(state) if is_terminal_outcome(state) => {
                moved_to_settled = true;
                guard.settled_dir.join(&name)
            }
            _ => guard.active_dir.join(&name),
        };
        if destination.exists() {
            let _ = fs::remove_dir_all(&destination);
        }
        if fs::rename(&path, &destination).is_err() {
            has_unclassified_legacy = true;
        }
    }

    if moved_to_settled {
        prune_settled(&guard.settled_dir);
    }
    Ok(has_unclassified_legacy)
}

fn read_receipt_outcome(receipt_path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(receipt_path).ok()?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return None;
    }
    let content = fs::read_to_string(receipt_path).ok()?;
    let mut lines = content.lines();
    if lines.next()? != "cliora-tx-v1" {
        return None;
    }
    let _id = lines.next()?;
    let _identity = lines.next()?;
    let _rev = lines.next()?;
    let outcome = lines.next()?;
    Some(outcome.to_owned())
}

/// Strictly O(1) in steady state: checks `transactions/` has no legacy entries
/// and `transactions/active/` is empty.
fn require_settled(guard: &TxLockGuard) -> Result<(), RpcError> {
    let has_unclassified = migrate_legacy_receipts(guard)?;
    if has_unclassified {
        return Err(RpcError::new(
            "unsettled_transaction",
            "存在未核查写入，暂停读取或写入；请先打开写入恢复。",
        ));
    }
    let mut active_entries = fs::read_dir(&guard.active_dir).map_err(|error| {
        RpcError::new(
            "tx_io_error",
            format!("Failed reading active transactions directory: {error}"),
        )
    })?;
    if active_entries.next().is_some() {
        return Err(RpcError::new(
            "unsettled_transaction",
            "存在未核查写入，暂停读取或写入；请先打开写入恢复。",
        ));
    }
    Ok(())
}

fn archive_to_settled(guard: &TxLockGuard, id: &str) -> Result<(), RpcError> {
    let src = guard.active_dir.join(id);
    let dst = guard.settled_dir.join(id);
    match fs::symlink_metadata(&src) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting active transaction {id}: {error}"),
            ));
        }
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    format!("Active transaction directory {id} is a symbolic link or invalid"),
                ));
            }
        }
    }
    match fs::symlink_metadata(&dst) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting settled transaction {id}: {error}"),
            ));
        }
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    format!("Settled transaction directory {id} is a symbolic link or invalid"),
                ));
            }
            let _ = fs::remove_dir_all(&dst);
        }
    }
    fs::rename(&src, &dst).map_err(|error| {
        RpcError::new(
            "tx_io_error",
            format!("Failed archiving settled transaction {id}: {error}"),
        )
    })?;
    prune_settled(&guard.settled_dir);
    Ok(())
}

fn move_settled_to_active(guard: &TxLockGuard, id: &str) -> Result<(PathBuf, bool), RpcError> {
    let active = guard.active_dir.join(id);
    match fs::symlink_metadata(&active) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    format!("Active transaction directory {id} is a symbolic link or invalid"),
                ));
            }
            return Ok((active, false));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting active transaction {id}: {error}"),
            ));
        }
    }
    let settled = guard.settled_dir.join(id);
    match fs::symlink_metadata(&settled) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    format!("Settled transaction directory {id} is a symbolic link or invalid"),
                ));
            }
            fs::rename(&settled, &active).map_err(|error| {
                RpcError::new(
                    "tx_io_error",
                    format!("Failed reactivating settled transaction {id}: {error}"),
                )
            })?;
            Ok((active, true))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok((active, false)),
        Err(error) => Err(RpcError::new(
            "tx_io_error",
            format!("Failed inspecting settled transaction {id}: {error}"),
        )),
    }
}

fn prune_settled(settled_dir: &Path) {
    let Ok(entries) = fs::read_dir(settled_dir) else {
        return;
    };
    let mut items: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let receipt_path = path.join("receipt");
        let modified = fs::metadata(&receipt_path)
            .or_else(|_| fs::metadata(&path))
            .and_then(|meta| meta.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        items.push((modified, name, path));
    }
    if items.len() <= MAX_SETTLED_RECEIPTS {
        return;
    }
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, old_path) in items.into_iter().skip(MAX_SETTLED_RECEIPTS) {
        let _ = fs::remove_dir_all(old_path);
    }
}

pub fn format_receipt(receipt: &TxReceipt) -> String {
    let mut out = format!(
        "cliora-tx-v1\n{}\n{}\n{}\n{}\n",
        receipt.id, receipt.identity, receipt.target_revision, receipt.outcome
    );
    for item in &receipt.items {
        let encoded = base64::engine::general_purpose::STANDARD.encode(&item.path);
        out.push_str(&format!(
            "{encoded}\t{}\t{}\t{}\n",
            item.before, item.after, item.state
        ));
    }
    out
}

pub fn parse_receipt(env: &HostEnv, target_id: &str, text: &str) -> Result<TxReceipt, RpcError> {
    let mut lines = text.lines();
    if lines.next() != Some("cliora-tx-v1") {
        return Err(RpcError::new(
            "invalid_receipt",
            "远程写入回执无效；请保留备份并核查",
        ));
    }
    let id = lines.next().unwrap_or_default().to_owned();
    let identity = lines.next().unwrap_or_default().to_owned();
    let target_revision = lines
        .next()
        .unwrap_or_default()
        .parse::<i64>()
        .unwrap_or(-1);
    let outcome = lines.next().unwrap_or_default().to_owned();
    if !valid_id(&id) {
        return Err(RpcError::new(
            "invalid_receipt",
            "远程写入回执 ID 无效",
        ));
    }
    let mut items = Vec::new();
    for line in lines {
        let values: Vec<_> = line.split('\t').collect();
        if values.len() != 4 || !valid_hash(values[1]) || !valid_hash(values[2]) {
            return Err(RpcError::invalid_path("Invalid receipt item format"));
        }
        let path_bytes = base64::engine::general_purpose::STANDARD
            .decode(values[0])
            .map_err(|_| RpcError::invalid_path("Invalid base64 path in receipt"))?;
        let path = String::from_utf8(path_bytes)
            .map_err(|_| RpcError::invalid_path("Non-UTF8 path in receipt"))?;
        env.resolve_path(&path)?;
        if items.len() >= MAX_TX_ITEMS {
            return Err(RpcError::new("limit_exceeded", "Receipt item limit exceeded"));
        }
        items.push(TxItem {
            path,
            before: values[1].to_owned(),
            after: values[2].to_owned(),
            state: values[3].to_owned(),
            observed: None,
        });
    }
    Ok(TxReceipt {
        id,
        target_id: target_id.to_owned(),
        target_revision,
        identity,
        outcome,
        items,
    })
}

fn ensure_safe_tx_dir(tx_dir: &Path) -> Result<(), RpcError> {
    let meta = fs::symlink_metadata(tx_dir).map_err(|error| {
        RpcError::new(
            "tx_journal_failed",
            format!("Failed inspecting transaction directory: {error}"),
        )
    })?;
    if is_symlink_or_reparse(&meta) || !meta.is_dir() {
        return Err(RpcError::new(
            "permission",
            format!("Transaction directory is a symbolic link or invalid: {}", tx_dir.display()),
        ));
    }
    Ok(())
}

fn read_safe_receipt_file(receipt_path: &Path) -> Result<String, RpcError> {
    let meta = fs::symlink_metadata(receipt_path).map_err(|error| {
        RpcError::new("tx_io_error", format!("Failed inspecting receipt: {error}"))
    })?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err(RpcError::new(
            "permission",
            "Transaction receipt is a symbolic link or invalid",
        ));
    }
    if meta.len() as usize > MAX_LIST_BYTES {
        return Err(RpcError::new(
            "limit_exceeded",
            "远程写入回执超出读取上限",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(receipt_path).map_err(|error| {
        RpcError::new("tx_io_error", format!("Failed opening receipt: {error}"))
    })?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = file.read(&mut chunk).map_err(|error| {
            RpcError::new("tx_io_error", format!("Failed reading receipt: {error}"))
        })?;
        if read == 0 {
            break;
        }
        if buf.len().saturating_add(read) > MAX_LIST_BYTES {
            return Err(RpcError::new(
                "limit_exceeded",
                "远程写入回执超出读取上限",
            ));
        }
        buf.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(buf).map_err(|_| {
        RpcError::new(
            "invalid_receipt",
            "远程写入回执编码无效；请保留备份并核查",
        )
    })
}

fn read_safe_tx_receipt(
    env: &HostEnv,
    tx_dir: &Path,
    target_id: &str,
) -> Result<Option<TxReceipt>, RpcError> {
    match fs::symlink_metadata(tx_dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting transaction directory: {error}"),
            ));
        }
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    format!(
                        "Transaction directory is a symbolic link or invalid: {}",
                        tx_dir.display()
                    ),
                ));
            }
        }
    }
    let receipt_path = tx_dir.join("receipt");
    match fs::symlink_metadata(&receipt_path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting receipt: {error}"),
            ));
        }
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(RpcError::new(
                    "permission",
                    "Transaction receipt is a symbolic link or invalid",
                ));
            }
        }
    }
    let text = read_safe_receipt_file(&receipt_path)?;
    let parsed = parse_receipt(env, target_id, &text)?;
    Ok(Some(parsed))
}

fn persist_receipt(tx_dir: &Path, receipt: &TxReceipt, hooks: &FaultHooks) -> Result<(), RpcError> {
    ensure_safe_tx_dir(tx_dir)?;
    let next_path = tx_dir.join("receipt.next");
    let final_path = tx_dir.join("receipt");
    if path_is_symlink_or_reparse(&next_path).unwrap_or(true) {
        return Err(RpcError::new(
            "permission",
            "Transaction receipt.next is a symbolic link",
        ));
    }
    if path_is_symlink_or_reparse(&final_path).unwrap_or(true) {
        return Err(RpcError::new(
            "permission",
            "Transaction receipt is a symbolic link",
        ));
    }
    #[cfg(test)]
    if hooks.fail_journal_write {
        return Err(RpcError::new(
            "tx_journal_failed",
            "Injected journal persistence failure",
        ));
    }
    let _ = hooks;
    let body = format_receipt(receipt);
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&next_path).map_err(|error| {
        RpcError::new(
            "tx_journal_failed",
            format!("Failed writing receipt.next: {error}"),
        )
    })?;
    file.write_all(body.as_bytes()).map_err(|error| {
        RpcError::new(
            "tx_journal_failed",
            format!("Failed writing receipt body: {error}"),
        )
    })?;
    file.sync_all().map_err(|error| {
        RpcError::new(
            "tx_journal_failed",
            format!("Failed syncing receipt.next: {error}"),
        )
    })?;
    drop(file);
    atomic_replace(&next_path, &final_path).map_err(|error| {
        RpcError::new(
            "tx_journal_failed",
            format!("Failed replacing receipt: {error}"),
        )
    })
}

fn commit_with_hooks(
    env: &HostEnv,
    params: TxCommitParams,
    binary: &[u8],
    cancel: &CancelToken,
    hooks: &FaultHooks,
) -> Result<TxReceipt, RpcError> {
    if params.items.is_empty() {
        return Err(RpcError::invalid_request("tx.commit requires at least one item"));
    }
    if params.items.len() > MAX_TX_ITEMS || binary.len() > MAX_TX_BYTES {
        return Err(RpcError::new("limit_exceeded", "远程写入超过事务上限"));
    }
    let id = match params.id {
        Some(ref id) => {
            if !valid_id(id) {
                return Err(RpcError::invalid_request("Invalid transaction id"));
            }
            id.clone()
        }
        None => Uuid::new_v4().to_string(),
    };

    // Deduplicate/sort by path deterministically and validate every spec.
    let mut changes: BTreeMap<String, (PathBuf, String, Option<&[u8]>)> = BTreeMap::new();
    let mut total_payload = 0usize;
    for spec in &params.items {
        let resolved = env.resolve_path(&spec.path)?;
        if !valid_hash(&spec.expected_before) {
            return Err(RpcError::invalid_request("Invalid expectedBefore hash"));
        }
        let payload = if spec.remove {
            None
        } else {
            let end = spec
                .byte_offset
                .checked_add(spec.byte_len)
                .ok_or_else(|| RpcError::invalid_request("Transaction item slice overflow"))?;
            if end > binary.len() {
                return Err(RpcError::invalid_request(
                    "Transaction item slice exceeds binary payload",
                ));
            }
            total_payload = total_payload.saturating_add(spec.byte_len);
            if total_payload > MAX_TX_BYTES {
                return Err(RpcError::new("limit_exceeded", "远程写入超过事务上限"));
            }
            Some(&binary[spec.byte_offset..end])
        };
        changes.insert(
            spec.path.clone(),
            (resolved, spec.expected_before.clone(), payload),
        );
    }

    // Check cancellation before entering the lock / commit phase.
    cancel.check()?;
    cancel.enter_commit_phase();

    let guard = lock_store(env)?;
    require_settled(&guard)?;

    // In-lock CAS pre-check eliminates the separate `versions()` round-trip and
    // prevents creating unnecessary failed receipts on normal version drift.
    for (resolved, expected_before, _) in changes.values() {
        let current = fingerprint(resolved)?;
        if !valid_hash(&current) {
            return Err(RpcError::new(
                "unsafe_target",
                "远程目标不是可安全替换的普通文件，或无法核查版本",
            ));
        }
        if current != *expected_before {
            return Err(RpcError::new(
                "cas_mismatch",
                "远程文件版本已变化，请保留草稿并刷新后比较",
            ));
        }
    }

    let tx_dir = guard.active_dir.join(&id);
    if fs::symlink_metadata(&tx_dir).is_ok() {
        return Err(RpcError::new("tx_conflict", "Transaction ID already exists"));
    }
    fs::create_dir(&tx_dir).map_err(|error| {
        RpcError::new(
            "tx_io_error",
            format!("Failed creating transaction directory: {error}"),
        )
    })?;
    set_private_dir_mode(&tx_dir)?;

    let ordered: Vec<(String, PathBuf, String, Option<&[u8]>)> = changes
        .into_iter()
        .map(|(logical, (resolved, before, data))| (logical, resolved, before, data))
        .collect();

    let mut receipt = TxReceipt {
        id: id.clone(),
        target_id: params.target_id,
        target_revision: params.target_revision,
        identity: params.identity,
        outcome: "preparing".to_owned(),
        items: ordered
            .iter()
            .map(|(logical, _, before, data)| TxItem {
                path: logical.clone(),
                state: "untouched".to_owned(),
                before: before.clone(),
                after: data.map(digest_hex).unwrap_or_else(|| "missing".to_owned()),
                observed: None,
            })
            .collect(),
    };

    persist_receipt(&tx_dir, &receipt, hooks)?;

    // Phase 1: Prepare (backup originals + write verified staging files)
    for (n, (_logical, resolved, _before, data)) in ordered.iter().enumerate() {
        let expected_before = receipt.items[n].before.clone();
        let expected_after = receipt.items[n].after.clone();
        if fingerprint(resolved)? != expected_before {
            receipt.outcome = "conflict_before_commit".to_owned();
            persist_receipt(&tx_dir, &receipt, hooks)?;
            cleanup_staging_files(&ordered, &receipt);
            archive_to_settled(&guard, &id)?;
            return Ok(receipt);
        }

        if expected_before != "missing" {
            let backup_path = tx_dir.join(format!("{n}.backup"));
            if copy_backup(resolved, &backup_path, &expected_before, n, hooks).is_err() {
                receipt.outcome = "prepare_failed".to_owned();
                persist_receipt(&tx_dir, &receipt, hooks)?;
                cleanup_staging_files(&ordered, &receipt);
                archive_to_settled(&guard, &id)?;
                return Ok(receipt);
            }
        }

        if let Some(bytes) = data {
            let staging = staging_path(resolved, &id, n);
            if stage_new_file(resolved, &staging, bytes, &expected_after).is_err() {
                receipt.outcome = "prepare_failed".to_owned();
                persist_receipt(&tx_dir, &receipt, hooks)?;
                cleanup_staging_files(&ordered, &receipt);
                archive_to_settled(&guard, &id)?;
                return Ok(receipt);
            }
        }

        receipt.items[n].state = "prepared".to_owned();
        persist_receipt(&tx_dir, &receipt, hooks)?;
    }

    // Phase 2: Recheck all items right before first mutation
    receipt.outcome = "committing".to_owned();
    persist_receipt(&tx_dir, &receipt, hooks)?;

    for (n, (_, resolved, _, _)) in ordered.iter().enumerate() {
        if fingerprint(resolved)? != receipt.items[n].before {
            receipt.outcome = "conflict_before_commit".to_owned();
            persist_receipt(&tx_dir, &receipt, hooks)?;
            cleanup_staging_files(&ordered, &receipt);
            archive_to_settled(&guard, &id)?;
            return Ok(receipt);
        }
    }

    // Phase 3: Apply mutations one by one; rollback on any error or drift
    for (n, (_, resolved, _, _)) in ordered.iter().enumerate() {
        #[cfg(test)]
        if let Some((idx, ref target_path, ref content)) = hooks.external_modify_before_replace_index
        {
            if idx == n {
                let p = env.resolve_path(target_path)?;
                let _ = fs::write(p, content);
            }
        }

        if fingerprint(resolved)? != receipt.items[n].before {
            receipt.items[n].state = "conflict".to_owned();
            run_rollback(env, &guard, &tx_dir, &ordered, &mut receipt, hooks)?;
            return Ok(receipt);
        }

        receipt.items[n].state = "applying".to_owned();
        persist_receipt(&tx_dir, &receipt, hooks)?;

        #[cfg(test)]
        if hooks.abort_after_apply_index == Some(n) {
            return Err(RpcError::new(
                "tx_interrupted",
                "Injected interruption during applying",
            ));
        }

        let apply_result = apply_single_item(env, resolved, &id, n, &receipt.items[n].after, hooks);
        match apply_result {
            Ok(()) => {
                receipt.items[n].state = "committed".to_owned();
                persist_receipt(&tx_dir, &receipt, hooks)?;
            }
            Err(_) => {
                run_rollback(env, &guard, &tx_dir, &ordered, &mut receipt, hooks)?;
                return Ok(receipt);
            }
        }
    }

    receipt.outcome = "committed".to_owned();
    persist_receipt(&tx_dir, &receipt, hooks)?;
    cleanup_staging_files(&ordered, &receipt);
    archive_to_settled(&guard, &id)?;
    Ok(receipt)
}

fn apply_single_item(
    env: &HostEnv,
    resolved: &Path,
    id: &str,
    index: usize,
    after: &str,
    hooks: &FaultHooks,
) -> Result<(), RpcError> {
    #[cfg(test)]
    {
        if let Some((idx, ref target_path, ref content)) = hooks.external_modify_during_replace_fail
        {
            if idx == index {
                let p = env.resolve_path(target_path)?;
                let _ = fs::write(p, content);
                return Err(RpcError::new("tx_apply_failed", "Injected replace failure"));
            }
        }
        if hooks.fail_replace_index == Some(index) {
            return Err(RpcError::new("tx_apply_failed", "Injected replace failure"));
        }
    }
    let _ = (env, hooks);
    if after == "missing" {
        match fs::remove_file(resolved) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(RpcError::new(
                "tx_apply_failed",
                format!("Failed removing {}: {error}", resolved.display()),
            )),
        }
    } else {
        let staging = staging_path(resolved, id, index);
        atomic_replace(&staging, resolved).map_err(|error| {
            RpcError::new(
                "tx_apply_failed",
                format!("Failed replacing {}: {error}", resolved.display()),
            )
        })
    }
}

fn run_rollback(
    _env: &HostEnv,
    guard: &TxLockGuard,
    tx_dir: &Path,
    ordered: &[(String, PathBuf, String, Option<&[u8]>)],
    receipt: &mut TxReceipt,
    hooks: &FaultHooks,
) -> Result<(), RpcError> {
    // Persist the in-progress barrier BEFORE changing the first destination.
    receipt.outcome = "recovering".to_owned();
    persist_receipt(tx_dir, receipt, hooks)?;

    for n in (0..receipt.items.len()).rev() {
        let state = receipt.items[n].state.as_str();
        if !matches!(
            state,
            "committed" | "applying" | "rollback_failed" | "conflict"
        ) {
            continue;
        }
        let resolved = &ordered[n].1;
        let before = receipt.items[n].before.clone();
        let after = receipt.items[n].after.clone();
        let current = fingerprint(resolved).unwrap_or_else(|_| "unsafe".to_owned());

        if current == before {
            receipt.items[n].state = "rolled_back".to_owned();
        } else if current != after {
            receipt.items[n].state = "conflict".to_owned();
            receipt.outcome = "recovery_required".to_owned();
        } else if before == "missing" {
            match fs::remove_file(resolved) {
                Ok(()) => receipt.items[n].state = "rolled_back".to_owned(),
                Err(_) => {
                    receipt.items[n].state = "rollback_failed".to_owned();
                    receipt.outcome = "recovery_required".to_owned();
                }
            }
        } else {
            let backup = tx_dir.join(format!("{n}.backup"));
            let restore_tmp = restore_path(resolved, &receipt.id);
            if restore_before(resolved, &backup, &restore_tmp, &before, &after, n, hooks) {
                receipt.items[n].state = "rolled_back".to_owned();
            } else {
                receipt.items[n].state = "rollback_failed".to_owned();
                receipt.outcome = "recovery_required".to_owned();
            }
        }
        persist_receipt(tx_dir, receipt, hooks)?;
    }

    cleanup_staging_files(ordered, receipt);
    if receipt.outcome == "recovering" {
        receipt.outcome = "rolled_back".to_owned();
    }
    persist_receipt(tx_dir, receipt, hooks)?;
    if is_terminal_outcome(&receipt.outcome) {
        archive_to_settled(guard, &receipt.id)?;
    }
    Ok(())
}

fn restore_before(
    destination: &Path,
    backup: &Path,
    staging: &Path,
    before: &str,
    after: &str,
    index: usize,
    hooks: &FaultHooks,
) -> bool {
    if fingerprint(backup).ok().as_deref() != Some(before) {
        return false;
    }
    if fs::symlink_metadata(staging).is_ok() {
        if !owned_restore(staging, before) {
            return false;
        }
    } else {
        let Ok(bytes) = fs::read(backup) else {
            return false;
        };
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let Ok(mut file) = options.open(staging) else {
            return false;
        };
        if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
            return false;
        }
    }
    if !owned_restore(staging, before) {
        return false;
    }
    if set_private_file_mode(staging).is_err() {
        return false;
    }
    if fingerprint(destination).ok().as_deref() != Some(after) {
        return false;
    }
    #[cfg(test)]
    if hooks.fail_restore_index == Some(index) {
        return false;
    }
    let _ = (index, hooks);
    atomic_replace(staging, destination).is_ok()
}

fn list_receipts(env: &HostEnv, target_id: &str) -> Result<Vec<TxReceipt>, RpcError> {
    let tx_root = env.cliora_root().join("transactions");
    match fs::symlink_metadata(&tx_root) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(RpcError::new(
                "tx_io_error",
                format!("Failed inspecting transactions directory: {error}"),
            ));
        }
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RpcError::new(
                    "permission",
                    "Transactions directory is a symbolic link or invalid",
                ));
            }
        }
    }
    let mut receipts = Vec::new();
    let mut total_bytes = 0usize;

    let mut read_bucket = |dir: &Path,
                           skip_buckets: bool,
                           strict_blocking: bool|
     -> Result<Vec<(SystemTime, TxReceipt)>, RpcError> {
        let mut collected = Vec::new();
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(collected),
            Err(error) => {
                if strict_blocking {
                    return Err(RpcError::new(
                        "tx_io_error",
                        format!("Failed reading transactions directory {}: {error}", dir.display()),
                    ));
                }
                return Ok(collected);
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    if strict_blocking {
                        return Err(RpcError::new(
                            "tx_io_error",
                            format!("Failed reading transaction entry: {error}"),
                        ));
                    }
                    continue;
                }
            };
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if skip_buckets && matches!(name_str.as_ref(), "active" | "settled" | "lock") {
                continue;
            }
            let entry_path = entry.path();
            let dir_meta = match fs::symlink_metadata(&entry_path) {
                Ok(meta) => meta,
                Err(error) => {
                    if strict_blocking {
                        return Err(RpcError::new(
                            "invalid_receipt",
                            format!("Unsettled transaction entry {name_str} is unreadable: {error}"),
                        ));
                    }
                    continue;
                }
            };
            if is_symlink_or_reparse(&dir_meta) || !dir_meta.is_dir() {
                if strict_blocking {
                    return Err(RpcError::new(
                        "invalid_receipt",
                        format!(
                            "Unsettled transaction entry {name_str} is invalid or a symbolic link"
                        ),
                    ));
                }
                continue;
            }
            let receipt_path = entry_path.join("receipt");
            let meta = match fs::symlink_metadata(&receipt_path) {
                Ok(meta) => meta,
                Err(error) => {
                    if strict_blocking {
                        return Err(RpcError::new(
                            "invalid_receipt",
                            format!(
                                "Unsettled transaction receipt {name_str} is missing or unreadable: {error}"
                            ),
                        ));
                    }
                    continue;
                }
            };
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                if strict_blocking {
                    return Err(RpcError::new(
                        "invalid_receipt",
                        format!(
                            "Unsettled transaction receipt {name_str} is invalid or a symbolic link"
                        ),
                    ));
                }
                continue;
            }
            let text = match read_safe_receipt_file(&receipt_path) {
                Ok(text) => text,
                Err(error) => {
                    if strict_blocking || error.code == "limit_exceeded" {
                        return Err(error);
                    }
                    continue;
                }
            };
            total_bytes = total_bytes.saturating_add(text.len());
            if total_bytes > MAX_LIST_BYTES {
                return Err(RpcError::new("limit_exceeded", "远程写入回执超出读取上限"));
            }
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            match parse_receipt(env, target_id, &text) {
                Ok(parsed) => collected.push((modified, parsed)),
                Err(error) => {
                    if strict_blocking {
                        return Err(RpcError::new(
                            "invalid_receipt",
                            format!("Unsettled transaction receipt {name_str} is malformed: {}", error.message),
                        ));
                    }
                }
            }
        }
        collected.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
        Ok(collected)
    };

    // Active receipts first, then legacy, then settled.
    // Active and legacy buckets block `require_settled`, so unreadable or malformed entries must surface.
    let active = read_bucket(&tx_root.join("active"), false, true)?;
    let legacy = read_bucket(&tx_root, true, true)?;
    let settled = read_bucket(&tx_root.join("settled"), false, false)?;

    let mut seen = std::collections::HashSet::new();
    for (_, r) in active.into_iter().chain(legacy).chain(settled) {
        if seen.insert(r.id.clone()) {
            receipts.push(r);
        }
    }
    Ok(receipts)
}

fn inspect_with_hooks(
    env: &HostEnv,
    params: TxInspectParams,
    cancel: &CancelToken,
    hooks: &FaultHooks,
) -> Result<TxReceipt, RpcError> {
    if !valid_id(&params.id) {
        return Err(RpcError::invalid_path("Invalid transaction ID"));
    }
    cancel.check()?;
    cancel.enter_commit_phase();

    let guard = lock_store(env)?;
    let _ = migrate_legacy_receipts(&guard)?;

    let active_tx = guard.active_dir.join(&params.id);
    let settled_tx = guard.settled_dir.join(&params.id);

    let (mut tx_dir, mut receipt) = if let Some(parsed) =
        read_safe_tx_receipt(env, &active_tx, &params.target_id)?
    {
        (active_tx, parsed)
    } else if let Some(parsed) = read_safe_tx_receipt(env, &settled_tx, &params.target_id)? {
        (settled_tx.clone(), parsed)
    } else {
        let fallback = params.fallback.ok_or_else(|| {
            RpcError::new(
                "not_found",
                "Remote journal missing; inspect using the original local receipt",
            )
        })?;
        if fallback.id != params.id
            || fallback.target_id != params.target_id
            || fallback.target_revision != params.target_revision
            || fallback.identity != params.identity
            || fallback.items.is_empty()
            || fallback.items.len() > MAX_TX_ITEMS
        {
            return Err(RpcError::invalid_path("Fallback receipt does not match host or schema"));
        }
        for item in &fallback.items {
            env.resolve_path(&item.path)?;
            if !valid_hash(&item.before) || !valid_hash(&item.after) {
                return Err(RpcError::invalid_path("Fallback receipt contains invalid hash"));
            }
        }
        fs::create_dir_all(&active_tx).map_err(|error| {
            RpcError::new(
                "tx_io_error",
                format!("Failed creating recovery tx dir: {error}"),
            )
        })?;
        set_private_dir_mode(&active_tx)?;
        let normalized = TxReceipt {
            outcome: "preparing".to_owned(),
            items: fallback
                .items
                .into_iter()
                .map(|item| TxItem {
                    state: "untouched".to_owned(),
                    observed: None,
                    ..item
                })
                .collect(),
            ..fallback
        };
        (active_tx, normalized)
    };

    // Enforce host identity and revision binding.
    if receipt.identity != params.identity || receipt.target_revision != params.target_revision {
        return Err(RpcError::new(
            "tx_identity_mismatch",
            "写入回执属于另一主机修订，禁止对当前主机执行恢复",
        ));
    }

    let ordered: Vec<(String, PathBuf, String, Option<&[u8]>)> = receipt
        .items
        .iter()
        .map(|item| {
            let resolved = env.resolve_path(&item.path)?;
            Ok((item.path.clone(), resolved, item.before.clone(), None))
        })
        .collect::<Result<Vec<_>, RpcError>>()?;

    let terminal = is_terminal_outcome(&receipt.outcome);
    let mut restore_started = false;

    if params.rollback && (!terminal || receipt.outcome == "committed") {
        let may_restore = if terminal {
            // A completed historical transaction must not undo a later write,
            // nor partially restore its other files before detecting drift.
            ordered.iter().enumerate().all(|(n, (_, resolved, _, _))| {
                fingerprint(resolved)
                    .map(|cur| cur == receipt.items[n].before || cur == receipt.items[n].after)
                    .unwrap_or(false)
            })
        } else {
            true
        };
        if may_restore {
            let (active_dir, moved_from_settled) = move_settled_to_active(&guard, &receipt.id)?;
            tx_dir = active_dir;
            let previous_outcome = receipt.outcome.clone();
            receipt.outcome = "recovering".to_owned();
            if let Err(error) = persist_receipt(&tx_dir, &receipt, hooks) {
                receipt.outcome = previous_outcome;
                if moved_from_settled {
                    // No target file has been mutated yet; move the untouched receipt back
                    // to `settled/` so a transient journal failure never deadlocks `require_settled`.
                    let _ = fs::rename(&tx_dir, &settled_tx);
                }
                return Err(error);
            }
            restore_started = true;
            // Perform rollback directly on tx_dir without auto-archiving yet (observe pass finishes state).
            run_rollback_in_place(&tx_dir, &ordered, &mut receipt, hooks)?;
        }
    }

    let mut all_before = true;
    let mut all_after = true;
    let mut observed_hashes = Vec::with_capacity(ordered.len());
    for (n, (_, resolved, _, _)) in ordered.iter().enumerate() {
        let current = fingerprint(resolved)?;
        if current != receipt.items[n].before {
            all_before = false;
        }
        if current != receipt.items[n].after {
            all_after = false;
        }
        observed_hashes.push(current);
    }

    if !terminal || restore_started {
        if all_after {
            receipt.outcome = "committed".to_owned();
            for item in &mut receipt.items {
                item.state = "committed".to_owned();
            }
        } else if all_before {
            receipt.outcome = "rolled_back".to_owned();
            for item in &mut receipt.items {
                item.state = "rolled_back".to_owned();
            }
        } else {
            receipt.outcome = "recovery_required".to_owned();
        }
        persist_receipt(&tx_dir, &receipt, hooks)?;
    }

    if matches!(receipt.outcome.as_str(), "committed" | "rolled_back") {
        cleanup_staging_files(&ordered, &receipt);
        cleanup_restore_files(&ordered, &receipt);
    }

    if is_terminal_outcome(&receipt.outcome) {
        archive_to_settled(&guard, &receipt.id)?;
    }

    for (item, current) in receipt.items.iter_mut().zip(observed_hashes) {
        item.observed = Some(
            if current == item.after {
                "after"
            } else if current == item.before {
                "before"
            } else {
                "conflict"
            }
            .to_owned(),
        );
    }

    Ok(receipt)
}

fn run_rollback_in_place(
    tx_dir: &Path,
    ordered: &[(String, PathBuf, String, Option<&[u8]>)],
    receipt: &mut TxReceipt,
    hooks: &FaultHooks,
) -> Result<(), RpcError> {
    for n in (0..receipt.items.len()).rev() {
        let state = receipt.items[n].state.as_str();
        if !matches!(
            state,
            "committed" | "applying" | "rollback_failed" | "conflict"
        ) {
            continue;
        }
        let resolved = &ordered[n].1;
        let before = receipt.items[n].before.clone();
        let after = receipt.items[n].after.clone();
        let current = fingerprint(resolved).unwrap_or_else(|_| "unsafe".to_owned());

        if current == before {
            receipt.items[n].state = "rolled_back".to_owned();
        } else if current != after {
            receipt.items[n].state = "conflict".to_owned();
            receipt.outcome = "recovery_required".to_owned();
        } else if before == "missing" {
            match fs::remove_file(resolved) {
                Ok(()) => receipt.items[n].state = "rolled_back".to_owned(),
                Err(_) => {
                    receipt.items[n].state = "rollback_failed".to_owned();
                    receipt.outcome = "recovery_required".to_owned();
                }
            }
        } else {
            let backup = tx_dir.join(format!("{n}.backup"));
            let restore_tmp = restore_path(resolved, &receipt.id);
            if restore_before(resolved, &backup, &restore_tmp, &before, &after, n, hooks) {
                receipt.items[n].state = "rolled_back".to_owned();
            } else {
                receipt.items[n].state = "rollback_failed".to_owned();
                receipt.outcome = "recovery_required".to_owned();
            }
        }
        persist_receipt(tx_dir, receipt, hooks)?;
    }

    cleanup_staging_files(ordered, receipt);
    if receipt.outcome == "recovering" {
        receipt.outcome = "rolled_back".to_owned();
    }
    persist_receipt(tx_dir, receipt, hooks)?;
    Ok(())
}

fn staging_path(dest: &Path, id: &str, index: usize) -> PathBuf {
    let mut name = dest.as_os_str().to_os_string();
    name.push(format!(".cliora-{id}-{index}.tmp"));
    PathBuf::from(name)
}

fn restore_path(dest: &Path, id: &str) -> PathBuf {
    let mut name = dest.as_os_str().to_os_string();
    name.push(format!(".cliora-{id}-restore"));
    PathBuf::from(name)
}

fn cleanup_staging_files(
    ordered: &[(String, PathBuf, String, Option<&[u8]>)],
    receipt: &TxReceipt,
) {
    for (n, (_, resolved, _, _)) in ordered.iter().enumerate() {
        let staging = staging_path(resolved, &receipt.id, n);
        if owned_restore(&staging, &receipt.items[n].after) {
            let _ = fs::remove_file(&staging);
        }
    }
}

fn cleanup_restore_files(
    ordered: &[(String, PathBuf, String, Option<&[u8]>)],
    receipt: &TxReceipt,
) {
    for (n, (_, resolved, _, _)) in ordered.iter().enumerate() {
        let restore = restore_path(resolved, &receipt.id);
        if owned_restore(&restore, &receipt.items[n].before) {
            let _ = fs::remove_file(&restore);
        }
    }
}

fn copy_backup(
    src: &Path,
    backup: &Path,
    expected_before: &str,
    index: usize,
    hooks: &FaultHooks,
) -> Result<(), RpcError> {
    #[cfg(test)]
    if hooks.fail_backup_index == Some(index) {
        return Err(RpcError::new("tx_prepare_failed", "Injected backup failure"));
    }
    let _ = (index, hooks);
    let bytes = fs::read(src).map_err(|error| {
        RpcError::new("tx_prepare_failed", format!("Failed reading source for backup: {error}"))
    })?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(backup).map_err(|error| {
        RpcError::new("tx_prepare_failed", format!("Failed creating backup: {error}"))
    })?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| {
            RpcError::new("tx_prepare_failed", format!("Failed writing backup: {error}"))
        })?;
    drop(file);
    if fingerprint(backup)? != expected_before {
        return Err(RpcError::new(
            "tx_prepare_failed",
            "Backup checksum mismatch",
        ));
    }
    Ok(())
}

fn stage_new_file(
    dest: &Path,
    staging: &Path,
    bytes: &[u8],
    expected_after: &str,
) -> Result<(), RpcError> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            RpcError::new(
                "tx_prepare_failed",
                format!("Failed creating parent directory {}: {error}", parent.display()),
            )
        })?;
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(staging).map_err(|error| {
        RpcError::new(
            "tx_prepare_failed",
            format!("Failed creating staging file: {error}"),
        )
    })?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| {
            RpcError::new(
                "tx_prepare_failed",
                format!("Failed writing staging file: {error}"),
            )
        })?;
    drop(file);
    if fingerprint(staging)? != expected_after {
        return Err(RpcError::new(
            "tx_prepare_failed",
            "Staging checksum mismatch",
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn atomic_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(src, dst)
}

#[cfg(windows)]
fn atomic_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let src_wide: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let ok = unsafe {
        MoveFileExW(
            src_wide.as_ptr(),
            dst_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
fn set_private_dir_mode(dir: &Path) -> Result<(), RpcError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|error| {
        RpcError::new(
            "permission",
            format!("Failed setting mode 0700 on {}: {error}", dir.display()),
        )
    })
}

#[cfg(not(unix))]
fn set_private_dir_mode(_dir: &Path) -> Result<(), RpcError> {
    Ok(())
}

#[cfg(unix)]
fn set_private_file_mode(path: &Path) -> Result<(), RpcError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| {
        RpcError::new(
            "permission",
            format!("Failed setting mode 0600 on {}: {error}", path.display()),
        )
    })
}

#[cfg(not(unix))]
fn set_private_file_mode(_path: &Path) -> Result<(), RpcError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_env() -> (tempfile::TempDir, HostEnv) {
        let dir = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(dir.path().to_path_buf());
        (dir, env)
    }

    fn commit_files(
        env: &HostEnv,
        files: &[(&str, Option<&[u8]>, &str)],
        hooks: &FaultHooks,
    ) -> Result<TxReceipt, RpcError> {
        let mut binary = Vec::new();
        let mut items = Vec::new();
        for (path, data, expected_before) in files {
            match data {
                Some(bytes) => {
                    let offset = binary.len();
                    binary.extend_from_slice(bytes);
                    items.push(TxCommitItemSpec {
                        path: (*path).to_owned(),
                        expected_before: (*expected_before).to_owned(),
                        remove: false,
                        byte_offset: offset,
                        byte_len: bytes.len(),
                    });
                }
                None => {
                    items.push(TxCommitItemSpec {
                        path: (*path).to_owned(),
                        expected_before: (*expected_before).to_owned(),
                        remove: true,
                        byte_offset: 0,
                        byte_len: 0,
                    });
                }
            }
        }
        commit_with_hooks(
            env,
            TxCommitParams {
                id: None,
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                items,
            },
            &binary,
            &CancelToken::new(),
            hooks,
        )
    }

    #[test]
    fn commit_archives_to_settled_prunes_to_32_and_migrates_legacy() {
        let (home, env) = test_env();
        // Seed 5 legacy settled receipts directly under transactions/<uuid>/
        let tx_root = home.path().join(".cliora/transactions");
        for i in 0..5 {
            let legacy_id = Uuid::new_v4().to_string();
            let legacy_dir = tx_root.join(&legacy_id);
            fs::create_dir_all(&legacy_dir).unwrap();
            let text = format!(
                "cliora-tx-v1\n{legacy_id}\nuser@host:22\n7\ncommitted\n"
            );
            fs::write(legacy_dir.join("receipt"), text).unwrap();
            let _ = i;
        }

        let mut prev = "missing".to_owned();
        for i in 0..35 {
            let body = format!("value-{i}");
            let receipt = commit_files(
                &env,
                &[("$HOME/a.txt", Some(body.as_bytes()), &prev)],
                &FaultHooks::default(),
            )
            .unwrap();
            assert_eq!(receipt.outcome, "committed");
            prev = digest_hex(body.as_bytes());
        }

        // active/ must be empty (O(1) steady state)
        assert_eq!(fs::read_dir(tx_root.join("active")).unwrap().count(), 0);
        // settled/ must be pruned to 32
        assert_eq!(
            fs::read_dir(tx_root.join("settled")).unwrap().count(),
            MAX_SETTLED_RECEIPTS
        );
        // transactions/ itself must only have active, settled, lock (all legacy migrated)
        let top_names: Vec<String> = fs::read_dir(&tx_root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(top_names.len(), 3);
    }

    #[test]
    fn cas_mismatch_fails_fast_without_creating_receipt() {
        let (home, env) = test_env();
        fs::write(home.path().join("a.txt"), b"actual").unwrap();
        let err = commit_files(
            &env,
            &[("$HOME/a.txt", Some(b"new"), &digest_hex(b"stale"))],
            &FaultHooks::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "cas_mismatch");
        assert!(list_receipts(&env, "target-1").unwrap().is_empty());
    }

    #[test]
    fn rollback_failure_blocks_new_writes_until_inspected_and_recovered() {
        let (home, env) = test_env();
        fs::write(home.path().join("a"), b"old-a").unwrap();
        fs::write(home.path().join("b"), b"old-b").unwrap();

        let hooks = FaultHooks {
            fail_replace_index: Some(1),
            fail_restore_index: Some(0),
            ..Default::default()
        };
        let failed = commit_files(
            &env,
            &[
                ("$HOME/a", Some(b"new-a"), &digest_hex(b"old-a")),
                ("$HOME/b", Some(b"new-b"), &digest_hex(b"old-b")),
            ],
            &hooks,
        )
        .unwrap();
        assert_eq!(failed.outcome, "recovery_required");
        assert_eq!(failed.items[0].state, "rollback_failed");

        // New write is blocked by unsettled active receipt
        let blocked = commit_files(
            &env,
            &[("$HOME/c", Some(b"blocked"), "missing")],
            &FaultHooks::default(),
        )
        .unwrap_err();
        assert_eq!(blocked.code, "unsettled_transaction");

        // Inspect with rollback=true resolves recovery and archives to settled
        let restored = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: failed.id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(restored.outcome, "rolled_back");
        assert!(restored
            .items
            .iter()
            .all(|item| item.state == "rolled_back" && item.observed.as_deref() == Some("before")));
        assert_eq!(fs::read(home.path().join("a")).unwrap(), b"old-a");
        assert_eq!(fs::read(home.path().join("b")).unwrap(), b"old-b");

        // Subsequent write succeeds now that active/ is empty
        let next = commit_files(
            &env,
            &[("$HOME/c", Some(b"allowed"), "missing")],
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(next.outcome, "committed");
    }

    #[test]
    fn historical_terminal_restore_refuses_to_undo_later_writes() {
        let (home, env) = test_env();
        fs::write(home.path().join("a"), b"base-a").unwrap();
        fs::write(home.path().join("b"), b"base-b").unwrap();

        let tx_a = commit_files(
            &env,
            &[
                ("$HOME/a", Some(b"A-a"), &digest_hex(b"base-a")),
                ("$HOME/b", Some(b"A-b"), &digest_hex(b"base-b")),
            ],
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(tx_a.outcome, "committed");

        let _tx_b = commit_files(
            &env,
            &[("$HOME/a", Some(b"later-B"), &digest_hex(b"A-a"))],
            &FaultHooks::default(),
        )
        .unwrap();

        let observed = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: tx_a.id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(observed.outcome, "committed");
        assert_eq!(observed.items[0].observed.as_deref(), Some("conflict"));
        assert_eq!(fs::read(home.path().join("a")).unwrap(), b"later-B");
        assert_eq!(fs::read(home.path().join("b")).unwrap(), b"A-b");
    }

    #[test]
    fn rejects_cross_host_recovery_and_tampered_restore_staging() {
        let (home, env) = test_env();
        fs::write(home.path().join("a"), b"old-a").unwrap();
        fs::write(home.path().join("b"), b"old-b").unwrap();

        let hooks = FaultHooks {
            fail_replace_index: Some(1),
            fail_restore_index: Some(0),
            ..Default::default()
        };
        let failed = commit_files(
            &env,
            &[
                ("$HOME/a", Some(b"new-a"), &digest_hex(b"old-a")),
                ("$HOME/b", Some(b"new-b"), &digest_hex(b"old-b")),
            ],
            &hooks,
        )
        .unwrap();

        // Cross-host identity rejected
        let cross = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: failed.id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "other@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap_err();
        assert_eq!(cross.code, "tx_identity_mismatch");

        // Tamper restore staging file with wrong content
        let restore_staging = restore_path(&home.path().join("a"), &failed.id);
        fs::write(&restore_staging, b"tampered").unwrap();

        let tampered = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: failed.id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(tampered.outcome, "recovery_required");
        assert_eq!(fs::read(home.path().join("a")).unwrap(), b"new-a");
    }

    #[test]
    fn interrupted_apply_leaves_active_barrier_and_recovers_cleanly() {
        let (home, env) = test_env();
        fs::write(home.path().join("a"), b"old-a").unwrap();
        fs::write(home.path().join("b"), b"old-b").unwrap();

        let hooks = FaultHooks {
            abort_after_apply_index: Some(1),
            ..Default::default()
        };
        assert!(commit_files(
            &env,
            &[
                ("$HOME/a", Some(b"new-a"), &digest_hex(b"old-a")),
                ("$HOME/b", Some(b"new-b"), &digest_hex(b"old-b")),
            ],
            &hooks,
        )
        .is_err());

        let receipts = list_receipts(&env, "target-1").unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].outcome, "committing");
        assert_eq!(receipts[0].items[0].state, "committed");
        assert_eq!(receipts[0].items[1].state, "applying");

        // Blocked until recovered
        assert_eq!(
            commit_files(
                &env,
                &[("$HOME/c", Some(b"x"), "missing")],
                &FaultHooks::default()
            )
            .unwrap_err()
            .code,
            "unsettled_transaction"
        );

        let recovered = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: receipts[0].id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(recovered.outcome, "rolled_back");
        assert_eq!(fs::read(home.path().join("a")).unwrap(), b"old-a");
        assert_eq!(fs::read(home.path().join("b")).unwrap(), b"old-b");
    }

    #[test]
    fn inspect_start_barrier_failure_returns_settled_receipt_without_deadlocking() {
        let (home, env) = test_env();
        fs::write(home.path().join("a"), b"old-a").unwrap();
        let committed = commit_files(
            &env,
            &[("$HOME/a", Some(b"new-a"), &digest_hex(b"old-a"))],
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(committed.outcome, "committed");

        let fail_hooks = FaultHooks {
            fail_journal_write: true,
            ..Default::default()
        };
        let err = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: committed.id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: true,
                fallback: None,
            },
            &CancelToken::new(),
            &fail_hooks,
        )
        .unwrap_err();
        assert_eq!(err.code, "tx_journal_failed");

        // File must remain untouched and receipt must be back in settled/ (active/ empty)
        assert_eq!(fs::read(home.path().join("a")).unwrap(), b"new-a");
        let tx_root = home.path().join(".cliora/transactions");
        assert_eq!(fs::read_dir(tx_root.join("active")).unwrap().count(), 0);
        assert!(tx_root.join("settled").join(&committed.id).join("receipt").is_file());

        // Subsequent commit must NOT deadlock with unsettled_transaction
        let next = commit_files(
            &env,
            &[("$HOME/b", Some(b"ok"), "missing")],
            &FaultHooks::default(),
        )
        .unwrap();
        assert_eq!(next.outcome, "committed");
    }

    #[test]
    fn list_receipts_surfaces_corrupted_active_and_legacy_receipts() {
        let (home, env) = test_env();
        let tx_root = home.path().join(".cliora/transactions");
        let bad_active = tx_root.join("active").join(Uuid::new_v4().to_string());
        fs::create_dir_all(&bad_active).unwrap();
        fs::write(bad_active.join("receipt"), "not-a-valid-receipt").unwrap();

        let err = list_receipts(&env, "target-1").unwrap_err();
        assert_eq!(err.code, "invalid_receipt");

        fs::remove_dir_all(&bad_active).unwrap();
        let bad_legacy = tx_root.join(Uuid::new_v4().to_string());
        fs::create_dir_all(&bad_legacy).unwrap();
        fs::write(bad_legacy.join("receipt"), "corrupt-legacy").unwrap();

        let legacy_err = list_receipts(&env, "target-1").unwrap_err();
        assert_eq!(legacy_err.code, "invalid_receipt");
    }

    #[cfg(unix)]
    #[test]
    fn tx_rejects_symlinks_on_tx_dir_receipt_and_receipt_next() {
        let (home, env) = test_env();
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("victim");
        fs::write(&victim, b"secret").unwrap();

        let tx_root = home.path().join(".cliora/transactions");
        fs::create_dir_all(tx_root.join("active")).unwrap();
        fs::create_dir_all(tx_root.join("settled")).unwrap();

        // 1. Symlinked tx_dir in active/
        let sym_dir_id = Uuid::new_v4().to_string();
        std::os::unix::fs::symlink(outside.path(), tx_root.join("active").join(&sym_dir_id)).unwrap();
        let err = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: sym_dir_id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: false,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "permission");
        fs::remove_file(tx_root.join("active").join(&sym_dir_id)).unwrap();

        // 2. Symlinked receipt file inside active/<id>/
        let sym_receipt_id = Uuid::new_v4().to_string();
        let tx_dir = tx_root.join("active").join(&sym_receipt_id);
        fs::create_dir_all(&tx_dir).unwrap();
        std::os::unix::fs::symlink(&victim, tx_dir.join("receipt")).unwrap();
        let err = inspect_with_hooks(
            &env,
            TxInspectParams {
                id: sym_receipt_id.clone(),
                target_id: "target-1".into(),
                target_revision: 7,
                identity: "user@host:22".into(),
                rollback: false,
                fallback: None,
            },
            &CancelToken::new(),
            &FaultHooks::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "permission");

        // 3. Symlinked receipt.next inside active/<id>/ rejected by persist_receipt
        fs::remove_file(tx_dir.join("receipt")).unwrap();
        std::os::unix::fs::symlink(&victim, tx_dir.join("receipt.next")).unwrap();
        let dummy_receipt = TxReceipt {
            id: sym_receipt_id,
            target_id: "target-1".into(),
            target_revision: 7,
            identity: "user@host:22".into(),
            outcome: "preparing".into(),
            items: Vec::new(),
        };
        let err = persist_receipt(&tx_dir, &dummy_receipt, &FaultHooks::default()).unwrap_err();
        assert_eq!(err.code, "permission");
        assert_eq!(fs::read(&victim).unwrap(), b"secret");
    }
}
