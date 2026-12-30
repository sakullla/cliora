//! Files a paired phone uploads for a conversation.
//!
//! - A file arrives in chunks and is written under
//!   `data_local_dir()/sakullla/cliora-uploads/<random id>/`. That directory is
//!   outside every repository and outside Cliora's own data directories, which
//!   `safe_fs` never serves to an agent; that rule is not relaxed here.
//! - The phone names an upload by its own `upload_id`. It never names or learns
//!   a path: the stored file has a random name with an allowed extension, and
//!   the original name is only kept in the manifest beside it, for display.
//! - On Unix directories are 0700 and files 0600. A file is written as `.part`
//!   and renamed once complete; nothing that exists is overwritten and no
//!   symbolic link is followed.
//! - The manifest records which device uploaded the file and which conversation
//!   it was sent in, so a file is removed 24 hours after an upload that was not
//!   sent, 7 days after its conversation was closed, or at once when the
//!   conversation is deleted from the history. A file in a waiting prompt stays.
//!
//! Every method takes the time as an argument, so the rules are testable.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};

use base64::Engine;
use mobile_protocol::{
    AttachmentUploadPayload, ErrorCode, RpcErrorPayload, ATTACHMENT_CHUNK_BYTES,
    MAX_ATTACHMENT_FILE_BYTES, MAX_DEVICE_UNSENT_BYTES,
};
use serde::{Deserialize, Serialize};

use crate::database::Database;
use crate::safe_fs::{self, Expect};

/// How long an upload that was never sent is kept.
pub const UNSENT_TTL_SECS: u64 = 24 * 60 * 60;
/// How long a sent file is kept after its conversation was closed.
pub const CLOSED_TTL_SECS: u64 = 7 * 24 * 60 * 60;
/// The most files one device may hold without having sent them.
const MAX_DEVICE_UNSENT_FILES: usize = 256;
/// The longest display name.
const MAX_NAME_CHARS: usize = 120;
const MAX_MIME_CHARS: usize = 100;
const MANIFEST: &str = "manifest.json";

/// Extensions a stored file keeps, so a CLI recognizes its format. Anything
/// else is stored as `.bin`.
const EXTENSIONS: &[&str] = &[
    "txt", "log", "md", "markdown", "json", "jsonl", "toml", "yaml", "yml", "ini", "conf", "csv", "tsv", "xml", "html",
    "htm", "css", "js", "mjs", "cjs", "jsx", "ts", "tsx", "mts", "cts", "rs", "py", "go", "java", "kt", "swift", "c", "h",
    "cpp", "hpp", "cs", "rb", "php", "sql", "diff", "patch", "pdf", "png", "jpg", "jpeg", "gif", "webp", "heic", "svg",
    "docx", "xlsx", "pptx", "zip", "gz", "har",
];

/// Why an upload request was refused. `code` starts the message, so the phone
/// can word it in the user's language.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadError {
    pub kind: ErrorCode,
    pub code: &'static str,
    pub detail: String,
}

impl UploadError {
    fn new(kind: ErrorCode, code: &'static str, detail: impl Into<String>) -> Self {
        Self { kind, code, detail: detail.into() }
    }

    fn invalid(detail: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, "attachment_invalid", detail)
    }

    fn io(action: &str, error: impl std::fmt::Display) -> Self {
        Self::new(ErrorCode::InternalError, "attachment_storage_failed", format!("{action}：{error}"))
    }

    fn missing() -> Self {
        Self::new(ErrorCode::NotFound, "attachment_not_found", "附件不在电脑上或已被清理，请重新上传")
    }
}

impl std::fmt::Display for UploadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.detail)
    }
}

impl From<UploadError> for RpcErrorPayload {
    fn from(error: UploadError) -> Self {
        RpcErrorPayload::new(error.kind, error.to_string())
    }
}

/// One chunk as the phone sent it.
pub struct Chunk<'a> {
    pub upload_id: &'a str,
    pub name: &'a str,
    pub mime_type: &'a str,
    pub total_bytes: u64,
    pub offset: u64,
    pub data_base64: &'a str,
}

/// A complete upload, named by the store's own id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredRef {
    pub id: String,
    pub name: String,
}

/// A complete upload resolved for sending.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredFile {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
}

/// A conversation as the clean-up sees it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Owner {
    pub session_id: String,
    pub tool_id: String,
    pub native_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    upload_id: String,
    device_id: String,
    /// The original name, for display only.
    name: String,
    mime_type: String,
    total_bytes: u64,
    /// The random name the file is stored under.
    file: String,
    updated_at: u64,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    tool_id: Option<String>,
    #[serde(default)]
    native_id: Option<String>,
    #[serde(default)]
    closed_at: Option<u64>,
}

struct Entry {
    manifest: Manifest,
    received: u64,
}

impl Entry {
    fn complete(&self) -> bool {
        self.received == self.manifest.total_bytes
    }

    fn unsent(&self) -> bool {
        self.manifest.session_id.is_none()
    }
}

#[derive(Default)]
struct State {
    loaded: bool,
    /// By directory name, which is the store's own id of an upload.
    entries: HashMap<String, Entry>,
}

pub struct UploadStore {
    root: PathBuf,
    state: Mutex<State>,
}

/// The name shown for a file: its last component without control or
/// direction-changing characters, bounded with the extension kept.
fn display_name(raw: &str) -> String {
    let hidden = |c: char| {
        c.is_control() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
    };
    let base = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = base.chars().filter(|c| !hidden(*c)).collect();
    let clean = clean.trim();
    if clean.is_empty() || clean == "." || clean == ".." {
        return "file".into();
    }
    let count = clean.chars().count();
    if count <= MAX_NAME_CHARS {
        return clean.to_owned();
    }
    let extension = clean.rsplit_once('.').map(|(_, extension)| extension).filter(|extension| extension.chars().count() <= 10);
    let keep = MAX_NAME_CHARS - 1 - extension.map_or(0, |extension| extension.chars().count() + 1);
    let head: String = clean.chars().take(keep).collect();
    match extension {
        Some(extension) => format!("{head}….{extension}"),
        None => format!("{head}…"),
    }
}

fn stored_extension(name: &str) -> &'static str {
    let extension = name.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase()).unwrap_or_default();
    EXTENSIONS.iter().copied().find(|allowed| *allowed == extension).unwrap_or("bin")
}

fn valid_upload_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Only names this store made are ever joined to the root.
fn valid_directory(name: &str) -> bool {
    uuid::Uuid::parse_str(name).is_ok_and(|id| id.hyphenated().to_string() == name)
}

fn valid_stored_name(name: &str) -> bool {
    name.split_once('.').is_some_and(|(stem, extension)| {
        stem.len() == 32 && stem.bytes().all(|byte| byte.is_ascii_hexdigit()) && (extension == "bin" || EXTENSIONS.contains(&extension))
    })
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

fn private_options() -> OpenOptions {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options
}

/// The length of a regular file; a symbolic link or anything else is refused.
fn regular_len(path: &Path) -> std::io::Result<u64> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() {
        return Err(std::io::Error::other("不是普通文件"));
    }
    Ok(metadata.len())
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_dir())
}

fn part_name(file: &str) -> String {
    format!("{file}.part")
}

impl UploadStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root, state: Mutex::new(State::default()) }
    }

    fn ensure_root(&self) -> Result<(), UploadError> {
        let failed = |error: std::io::Error| UploadError::io("无法创建附件目录", error);
        if let Some(parent) = self.root.parent() {
            fs::create_dir_all(parent).map_err(failed)?;
        }
        match create_private_dir(&self.root) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(failed(error)),
        }
        if !is_real_dir(&self.root) {
            return Err(UploadError::io("附件目录不可用", "目标不是目录"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700)).map_err(failed)?;
        }
        Ok(())
    }

    /// The state, read from disk the first time it is needed.
    fn state(&self) -> MutexGuard<'_, State> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if !state.loaded {
            state.loaded = true;
            for id in self.directories() {
                if let Some(entry) = self.read_entry(&id) {
                    state.entries.insert(id, entry);
                }
            }
        }
        state
    }

    fn directories(&self) -> Vec<String> {
        if !is_real_dir(&self.root) {
            return Vec::new();
        }
        fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| valid_directory(name) && is_real_dir(&self.root.join(name)))
            .collect()
    }

    fn read_entry(&self, id: &str) -> Option<Entry> {
        let directory = self.root.join(id);
        let path = directory.join(MANIFEST);
        if regular_len(&path).ok()? > 64 * 1024 {
            return None;
        }
        let manifest: Manifest = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
        if !valid_stored_name(&manifest.file) {
            return None;
        }
        let received = match regular_len(&directory.join(&manifest.file)) {
            Ok(size) if size == manifest.total_bytes => size,
            Ok(_) => return None,
            // A file that is not finished yet; a whole `.part` was interrupted
            // before its rename and is finished by the next chunk.
            Err(_) => regular_len(&directory.join(part_name(&manifest.file))).unwrap_or(0).min(manifest.total_bytes.saturating_sub(1)),
        };
        Some(Entry { manifest, received })
    }

    fn write_manifest(&self, id: &str, manifest: &Manifest) -> Result<(), UploadError> {
        let failed = |error: String| UploadError::io("无法保存附件记录", error);
        let directory = self.root.join(id);
        if !is_real_dir(&directory) {
            return Err(UploadError::missing());
        }
        let bytes = serde_json::to_vec(manifest).map_err(|error| failed(error.to_string()))?;
        // A NamedTempFile is created 0600 and replaces the manifest atomically.
        let mut temporary = tempfile::NamedTempFile::new_in(&directory).map_err(|error| failed(error.to_string()))?;
        temporary.write_all(&bytes).map_err(|error| failed(error.to_string()))?;
        temporary.persist(directory.join(MANIFEST)).map_err(|error| failed(error.to_string()))?;
        Ok(())
    }

    /// Change one manifest on disk and then in memory.
    fn update(&self, state: &mut State, id: &str, change: impl FnOnce(&mut Manifest)) -> Result<(), UploadError> {
        let entry = state.entries.get_mut(id).ok_or_else(UploadError::missing)?;
        let mut next = entry.manifest.clone();
        change(&mut next);
        if next != entry.manifest {
            self.write_manifest(id, &next)?;
            entry.manifest = next;
        }
        Ok(())
    }

    /// Remove one upload. `remove_dir_all` does not follow links.
    fn remove(&self, state: &mut State, id: &str) -> bool {
        match fs::remove_dir_all(self.root.join(id)) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            // Kept in the list, so the next pass tries again.
            Err(_) => return false,
        }
        state.entries.remove(id).is_some()
    }

    fn find(state: &State, device_id: &str, upload_id: &str) -> Option<String> {
        state
            .entries
            .iter()
            .find(|(_, entry)| entry.manifest.device_id == device_id && entry.manifest.upload_id == upload_id)
            .map(|(id, _)| id.clone())
    }

    /// Accept one chunk of an upload.
    pub fn append(&self, device_id: &str, chunk: &Chunk<'_>, now: u64) -> Result<AttachmentUploadPayload, UploadError> {
        if !valid_upload_id(chunk.upload_id) {
            return Err(UploadError::invalid("上传编号无效"));
        }
        if chunk.total_bytes == 0 {
            return Err(UploadError::new(ErrorCode::InvalidRequest, "attachment_empty", "文件为空"));
        }
        if chunk.total_bytes > MAX_ATTACHMENT_FILE_BYTES {
            return Err(UploadError::new(
                ErrorCode::InvalidRequest,
                "attachment_too_large",
                format!("单个文件不能超过 {} MiB", MAX_ATTACHMENT_FILE_BYTES / (1024 * 1024)),
            ));
        }
        // Checked on the encoded length first, so an oversized chunk is never decoded.
        if chunk.data_base64.len() / 4 * 3 > ATTACHMENT_CHUNK_BYTES + 3 {
            return Err(UploadError::invalid("分块过大"));
        }
        let data = base64::engine::general_purpose::STANDARD
            .decode(chunk.data_base64.as_bytes())
            .map_err(|_| UploadError::invalid("分块数据无效"))?;
        let end = chunk.offset.checked_add(data.len() as u64).ok_or_else(|| UploadError::invalid("分块位置无效"))?;
        if data.is_empty() || data.len() > ATTACHMENT_CHUNK_BYTES || end > chunk.total_bytes {
            return Err(UploadError::invalid("分块大小或位置无效"));
        }
        let name = display_name(chunk.name);
        let mime_type: String = chunk.mime_type.chars().filter(|c| c.is_ascii_graphic()).take(MAX_MIME_CHARS).collect();

        let mut state = self.state();
        let id = match Self::find(&state, device_id, chunk.upload_id) {
            Some(id) => {
                let known = &state.entries[&id].manifest;
                if known.total_bytes != chunk.total_bytes || known.name != name {
                    return Err(UploadError::new(ErrorCode::Conflict, "attachment_content_mismatch", "同一上传编号对应的文件不同"));
                }
                id
            }
            // Nothing is held: the answer tells the phone to start at 0.
            None if chunk.offset > 0 => return Ok(Self::progress(chunk, 0)),
            None => self.create(&mut state, device_id, chunk, name, mime_type, now)?,
        };
        let entry = state.entries.get_mut(&id).ok_or_else(UploadError::missing)?;
        if chunk.offset > entry.received {
            return Ok(Self::progress(chunk, entry.received));
        }
        let directory = self.root.join(&id);
        if !is_real_dir(&directory) {
            state.entries.remove(&id);
            return Err(UploadError::missing());
        }
        let stored = directory.join(&entry.manifest.file);
        let part = directory.join(part_name(&entry.manifest.file));

        let overlap = (entry.received - chunk.offset).min(data.len() as u64) as usize;
        if overlap > 0 {
            let held = if entry.complete() { &stored } else { &part };
            regular_len(held).map_err(|error| UploadError::io("无法读取附件", error))?;
            let mut file = private_options().read(true).open(held).map_err(|error| UploadError::io("无法读取附件", error))?;
            let mut previous = vec![0; overlap];
            file.seek(SeekFrom::Start(chunk.offset))
                .and_then(|_| file.read_exact(&mut previous))
                .map_err(|error| UploadError::io("无法读取附件", error))?;
            if previous != data[..overlap] {
                return Err(UploadError::new(ErrorCode::Conflict, "attachment_content_mismatch", "同一位置的内容与已接收的不同"));
            }
        }
        let fresh = &data[overlap..];
        if !fresh.is_empty() {
            let failed = |error: std::io::Error| UploadError::io("无法写入附件", error);
            regular_len(&part).map_err(failed)?;
            let mut file: File = private_options().write(true).open(&part).map_err(failed)?;
            // Anything past the confirmed position is an interrupted write.
            let written = file
                .set_len(entry.received)
                .and_then(|()| file.seek(SeekFrom::Start(entry.received)))
                .and_then(|_| file.write_all(fresh))
                .and_then(|()| if end == chunk.total_bytes { file.sync_all() } else { Ok(()) });
            if let Err(error) = written {
                let _ = file.set_len(entry.received);
                return Err(failed(error));
            }
            drop(file);
            if end == chunk.total_bytes {
                // The name is random and the directory is private, so an
                // existing target is not ours: refuse instead of replacing it.
                if fs::symlink_metadata(&stored).is_ok() {
                    return Err(UploadError::io("无法保存附件", "目标已存在"));
                }
                fs::rename(&part, &stored).map_err(failed)?;
            }
            entry.received = end;
            entry.manifest.updated_at = now;
            if entry.complete() {
                let manifest = entry.manifest.clone();
                self.write_manifest(&id, &manifest)?;
            }
        }
        let received = state.entries[&id].received;
        Ok(Self::progress(chunk, received))
    }

    fn progress(chunk: &Chunk<'_>, received_bytes: u64) -> AttachmentUploadPayload {
        AttachmentUploadPayload {
            upload_id: chunk.upload_id.to_owned(),
            received_bytes,
            total_bytes: chunk.total_bytes,
            complete: received_bytes == chunk.total_bytes,
        }
    }

    fn create(
        &self,
        state: &mut State,
        device_id: &str,
        chunk: &Chunk<'_>,
        name: String,
        mime_type: String,
        now: u64,
    ) -> Result<String, UploadError> {
        // The announced size counts from the start, so parallel uploads cannot
        // pass the limit together.
        let (files, bytes) = state
            .entries
            .values()
            .filter(|entry| entry.unsent() && entry.manifest.device_id == device_id)
            .fold((0, 0), |(files, bytes), entry| (files + 1, bytes + entry.manifest.total_bytes));
        if files >= MAX_DEVICE_UNSENT_FILES || bytes + chunk.total_bytes > MAX_DEVICE_UNSENT_BYTES {
            return Err(UploadError::new(
                ErrorCode::InvalidRequest,
                "attachment_quota_exceeded",
                format!("这部手机未发送的附件合计不能超过 {} MiB，请先发送或移除一些", MAX_DEVICE_UNSENT_BYTES / (1024 * 1024)),
            ));
        }
        self.ensure_root()?;
        let id = uuid::Uuid::new_v4().hyphenated().to_string();
        let directory = self.root.join(&id);
        create_private_dir(&directory).map_err(|error| UploadError::io("无法创建附件目录", error))?;
        let manifest = Manifest {
            upload_id: chunk.upload_id.to_owned(),
            device_id: device_id.to_owned(),
            file: format!("{}.{}", uuid::Uuid::new_v4().simple(), stored_extension(&name)),
            name,
            mime_type,
            total_bytes: chunk.total_bytes,
            updated_at: now,
            session_id: None,
            tool_id: None,
            native_id: None,
            closed_at: None,
        };
        let prepared = private_options()
            .write(true)
            .create_new(true)
            .open(directory.join(part_name(&manifest.file)))
            .map_err(|error| UploadError::io("无法创建附件", error))
            .and_then(|_| self.write_manifest(&id, &manifest));
        if let Err(error) = prepared {
            let _ = fs::remove_dir_all(&directory);
            return Err(error);
        }
        state.entries.insert(id.clone(), Entry { manifest, received: 0 });
        Ok(id)
    }

    /// Cancel an upload or remove a file that was not sent. False when there
    /// was nothing to remove.
    pub fn discard(&self, device_id: &str, upload_id: &str) -> Result<bool, UploadError> {
        let mut state = self.state();
        let Some(id) = Self::find(&state, device_id, upload_id) else { return Ok(false) };
        if !state.entries[&id].unsent() {
            return Err(UploadError::new(ErrorCode::Conflict, "attachment_already_sent", "附件已随消息发送，不能移除"));
        }
        if !self.remove(&mut state, &id) {
            return Err(UploadError::io("无法移除附件", "目录仍在使用"));
        }
        Ok(true)
    }

    /// The complete upload this device made under `upload_id`. Another
    /// device's upload is reported as missing.
    pub fn claim(&self, device_id: &str, upload_id: &str) -> Result<StoredRef, UploadError> {
        let state = self.state();
        let id = Self::find(&state, device_id, upload_id).ok_or_else(UploadError::missing)?;
        let entry = &state.entries[&id];
        if !entry.complete() {
            return Err(UploadError::new(ErrorCode::InvalidRequest, "attachment_incomplete", "附件尚未上传完成"));
        }
        Ok(StoredRef { name: entry.manifest.name.clone(), id })
    }

    /// Record that these uploads are sent in `owner`'s conversation. Returns
    /// the ones that were not before, for `release`. A file belongs to one
    /// conversation: a launch retried after its first attempt went through is
    /// refused instead of starting a second conversation.
    pub fn bind(&self, ids: &[String], owner: &Owner) -> Result<Vec<String>, UploadError> {
        let mut state = self.state();
        for id in ids {
            let entry = state.entries.get(id).ok_or_else(UploadError::missing)?;
            if entry.manifest.session_id.as_ref().is_some_and(|session| *session != owner.session_id) {
                return Err(UploadError::new(ErrorCode::Conflict, "attachment_already_sent", "附件已用于另一个会话"));
            }
        }
        let mut bound: Vec<String> = Vec::new();
        for id in ids {
            if !state.entries.get(id).is_some_and(Entry::unsent) {
                continue;
            }
            let result = self.update(&mut state, id, |manifest| {
                manifest.session_id = Some(owner.session_id.clone());
                manifest.tool_id = Some(owner.tool_id.clone());
                manifest.native_id = owner.native_id.clone();
                manifest.closed_at = None;
            });
            if let Err(error) = result {
                self.release_in(&mut state, &bound);
                return Err(error);
            }
            bound.push(id.clone());
        }
        Ok(bound)
    }

    /// The message was not sent after all: the uploads can be sent again.
    pub fn release(&self, ids: &[String]) {
        self.release_in(&mut self.state(), ids);
    }

    fn release_in(&self, state: &mut State, ids: &[String]) {
        for id in ids {
            let _ = self.update(state, id, |manifest| {
                manifest.session_id = None;
                manifest.tool_id = None;
                manifest.native_id = None;
                manifest.closed_at = None;
            });
        }
    }

    /// The stored file behind a sent attachment, checked again on disk.
    pub fn resolve(&self, id: &str) -> Result<StoredFile, UploadError> {
        let state = self.state();
        let entry = state.entries.get(id).filter(|entry| entry.complete()).ok_or_else(UploadError::missing)?;
        let directory = self.root.join(id);
        let path = directory.join(&entry.manifest.file);
        if !is_real_dir(&directory) || regular_len(&path).ok() != Some(entry.manifest.total_bytes) {
            return Err(UploadError::missing());
        }
        // The same hard refusals as every other file an agent is given: a
        // protected directory, a device, a link that leaves this directory.
        let target = safe_fs::resolve_local_target(&path, Expect::File).map_err(|error| UploadError::io("无法读取附件", error))?;
        let root = safe_fs::canonical_root(&directory).map_err(|error| UploadError::io("无法读取附件", error))?;
        if target.parent() != Some(root.as_path()) {
            return Err(UploadError::missing());
        }
        Ok(StoredFile { path: target, name: entry.manifest.name.clone(), size: entry.manifest.total_bytes })
    }

    fn sent_in(state: &State, session_id: &str) -> Vec<String> {
        state
            .entries
            .iter()
            .filter(|(_, entry)| entry.manifest.session_id.as_deref() == Some(session_id))
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// The conversation `from` continues as `owner` (a restore, or a launch
    /// that now has its session).
    pub fn move_session(&self, from: &str, owner: &Owner) {
        let mut state = self.state();
        for id in Self::sent_in(&state, from) {
            let _ = self.update(&mut state, &id, |manifest| Self::adopt(manifest, owner));
        }
    }

    fn adopt(manifest: &mut Manifest, owner: &Owner) {
        manifest.session_id = Some(owner.session_id.clone());
        manifest.tool_id = Some(owner.tool_id.clone());
        if owner.native_id.is_some() {
            manifest.native_id = owner.native_id.clone();
        }
        manifest.closed_at = None;
    }

    /// Remember the agent's own session id before the conversation is gone.
    pub fn note_native(&self, session_id: &str, native_id: &str) {
        let mut state = self.state();
        for id in Self::sent_in(&state, session_id) {
            let _ = self.update(&mut state, &id, |manifest| manifest.native_id = Some(native_id.to_owned()));
        }
    }

    /// The conversation was closed: its files have 7 days left.
    pub fn close_session(&self, session_id: &str, now: u64) {
        let mut state = self.state();
        for id in Self::sent_in(&state, session_id) {
            let _ = self.update(&mut state, &id, |manifest| {
                manifest.closed_at.get_or_insert(now);
            });
        }
    }

    /// The conversation was deleted from the agent's history: its files go now.
    /// One in a waiting prompt (`queued`) stays for that prompt.
    pub fn delete_history(&self, tool_id: &str, native_id: &str, queued: &HashSet<String>) -> usize {
        let mut state = self.state();
        let ids: Vec<String> = state
            .entries
            .iter()
            .filter(|(id, entry)| {
                entry.manifest.tool_id.as_deref() == Some(tool_id)
                    && entry.manifest.native_id.as_deref() == Some(native_id)
                    && !queued.contains(*id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.iter().filter(|id| self.remove(&mut state, id)).count()
    }

    /// Remove what is due. `open` are the conversations that are live or can
    /// still be restored, `queued` the uploads waiting in their prompts.
    pub fn sweep(&self, now: u64, open: &[Owner], queued: &HashSet<String>) -> usize {
        let mut state = self.state();
        self.sweep_unlisted(&mut state, now);
        let ids: Vec<String> = state.entries.keys().cloned().collect();
        let mut removed = 0;
        for id in ids {
            let Some(entry) = state.entries.get(&id) else { continue };
            let manifest = &entry.manifest;
            let due = match manifest.session_id.as_deref() {
                None => now >= manifest.updated_at.saturating_add(UNSENT_TTL_SECS),
                Some(session_id) => {
                    // The conversation under its own id, or the one that
                    // continues the same agent session under a new id.
                    let owner = open.iter().find(|owner| owner.session_id == session_id).or_else(|| {
                        open.iter().find(|owner| {
                            manifest.native_id.is_some()
                                && owner.native_id == manifest.native_id
                                && manifest.tool_id.as_deref() == Some(owner.tool_id.as_str())
                        })
                    });
                    match owner {
                        Some(owner) => {
                            let _ = self.update(&mut state, &id, |manifest| Self::adopt(manifest, owner));
                            false
                        }
                        None => match manifest.closed_at {
                            Some(closed_at) => now >= closed_at.saturating_add(CLOSED_TTL_SECS),
                            // It ended without being closed here (a conversation
                            // without a restore record): count from now.
                            None => {
                                let _ = self.update(&mut state, &id, |manifest| manifest.closed_at = Some(now));
                                false
                            }
                        },
                    }
                }
            };
            if due && !queued.contains(&id) && self.remove(&mut state, &id) {
                removed += 1;
            }
        }
        removed
    }

    /// Directories without an entry: one whose manifest is readable is taken
    /// up, the rest of an interrupted creation is removed after a day.
    fn sweep_unlisted(&self, state: &mut State, now: u64) {
        for id in self.directories() {
            if state.entries.contains_key(&id) {
                continue;
            }
            if let Some(entry) = self.read_entry(&id) {
                state.entries.insert(id, entry);
                continue;
            }
            let path = self.root.join(&id);
            let modified = fs::symlink_metadata(&path)
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|age| age.as_secs());
            if modified.is_some_and(|modified| now >= modified.saturating_add(UNSENT_TTL_SECS)) {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

#[cfg(not(test))]
fn default_root() -> Option<PathBuf> {
    dirs::data_local_dir().map(|base| base.join("sakullla").join("cliora-uploads"))
}

/// Tests never touch the user's own directory.
#[cfg(test)]
fn default_root() -> Option<PathBuf> {
    static ROOT: LazyLock<tempfile::TempDir> = LazyLock::new(|| tempfile::tempdir().expect("temporary directory"));
    Some(ROOT.path().join("sakullla").join("cliora-uploads"))
}

static STORE: LazyLock<Option<UploadStore>> = LazyLock::new(|| default_root().map(UploadStore::new));

/// Whether this machine has a place for uploads.
pub fn available() -> bool {
    STORE.is_some()
}

pub fn store() -> Result<&'static UploadStore, UploadError> {
    STORE
        .as_ref()
        .ok_or_else(|| UploadError::new(ErrorCode::UnsupportedCapability, "attachment_unavailable", "无法确定本机数据目录"))
}

/// The conversation left the workbench (closed, or its record was dismissed).
pub(crate) fn session_closed(session_id: &str) {
    if let Some(store) = STORE.as_ref() {
        store.close_session(session_id, super::storage::unix_now_secs());
    }
}

pub(crate) fn note_native(session_id: &str, native_id: Option<&str>) {
    if let (Some(store), Some(native_id)) = (STORE.as_ref(), native_id) {
        store.note_native(session_id, native_id);
    }
}

pub(crate) fn session_restored(from: &str, owner: &Owner) {
    if let Some(store) = STORE.as_ref() {
        store.move_session(from, owner);
    }
}

/// The uploads waiting in a prompt, in a live conversation or in one that is
/// still to be restored.
fn queued(db: &Database) -> Result<HashSet<String>, String> {
    let mut ids = crate::workbench_restore::queued_upload_ids(db)?;
    ids.extend(crate::acp::queued_upload_ids());
    Ok(ids)
}

/// The history entry `native_id` was deleted through conversation
/// `session_id`, which belongs to the same CLI. A failure to read the queues
/// leaves the files to the periodic clean-up.
pub(crate) fn conversation_deleted(db: &Database, session_id: &str, native_id: &str) {
    if let (Some(store), Ok(Some(owner)), Ok(queued)) = (STORE.as_ref(), crate::acp::upload_owner(session_id), queued(db)) {
        store.delete_history(&owner.tool_id, native_id, &queued);
    }
}

/// The periodic clean-up. Nothing is removed when the records that say what is
/// still in use cannot be read.
pub(crate) fn sweep_now(db: &Database) -> Result<usize, String> {
    let Some(store) = STORE.as_ref() else { return Ok(0) };
    let mut open = crate::acp::upload_owners();
    open.extend(crate::workbench_restore::list(db)?.into_iter().map(|saved| Owner {
        session_id: saved.id,
        tool_id: saved.tool_id,
        native_id: saved.native_id,
    }));
    Ok(store.sweep(super::storage::unix_now_secs(), &open, &queued(db)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;

    const DAY: u64 = 24 * 60 * 60;

    fn temporary() -> (tempfile::TempDir, UploadStore) {
        let temp = tempfile::tempdir().unwrap();
        let store = UploadStore::new(temp.path().join("sakullla").join("cliora-uploads"));
        (temp, store)
    }

    #[allow(clippy::too_many_arguments)]
    fn send(store: &UploadStore, device: &str, id: &str, name: &str, total: u64, offset: u64, data: &[u8], now: u64) -> Result<AttachmentUploadPayload, UploadError> {
        let data_base64 = STANDARD.encode(data);
        store.append(
            device,
            &Chunk { upload_id: id, name, mime_type: "text/plain", total_bytes: total, offset, data_base64: &data_base64 },
            now,
        )
    }

    fn whole(store: &UploadStore, device: &str, id: &str, name: &str, now: u64) -> String {
        assert!(send(store, device, id, name, 5, 0, b"hello", now).unwrap().complete);
        store.claim(device, id).unwrap().id
    }

    fn owner(session: &str, native: Option<&str>) -> Owner {
        Owner { session_id: session.into(), tool_id: "codex".into(), native_id: native.map(Into::into) }
    }

    #[test]
    fn chunks_resume_repeat_and_refuse_other_content() {
        let (_temp, store) = temporary();
        let content: Vec<u8> = (0..ATTACHMENT_CHUNK_BYTES * 2 + 10).map(|index| (index % 251) as u8).collect();
        let total = content.len() as u64;
        let step = ATTACHMENT_CHUNK_BYTES;
        let first = send(&store, "phone", "upload-01", "a.log", total, 0, &content[..step], 1).unwrap();
        assert_eq!((first.received_bytes, first.complete), (step as u64, false));
        assert_eq!(store.claim("phone", "upload-01").unwrap_err().code, "attachment_incomplete");

        // The answer was lost: the same chunk again changes nothing.
        assert_eq!(send(&store, "phone", "upload-01", "a.log", total, 0, &content[..step], 2).unwrap(), first);
        // Other bytes at the same place, or another file under the same id.
        let error = send(&store, "phone", "upload-01", "a.log", total, 0, &[9; 16], 2).unwrap_err();
        assert_eq!((error.kind, error.code), (ErrorCode::Conflict, "attachment_content_mismatch"));
        assert_eq!(send(&store, "phone", "upload-01", "a.log", total + 1, 0, &content[..step], 2).unwrap_err().kind, ErrorCode::Conflict);
        // A gap writes nothing and says where to continue.
        assert_eq!(send(&store, "phone", "upload-01", "a.log", total, 2 * step as u64, &content[2 * step..], 2).unwrap().received_bytes, step as u64);

        // The desktop restarted: the position is read back from the disk.
        let store = UploadStore::new(store.root.clone());
        assert_eq!(send(&store, "phone", "upload-01", "a.log", total, 0, &content[..1], 3).unwrap().received_bytes, step as u64);
        // A chunk that overlaps what arrived is compared and then continued.
        let half = step / 2;
        assert_eq!(send(&store, "phone", "upload-01", "a.log", total, half as u64, &content[half..half + step], 3).unwrap().received_bytes, (half + step) as u64);
        send(&store, "phone", "upload-01", "a.log", total, (half + step) as u64, &content[half + step..2 * step], 3).unwrap();
        let done = send(&store, "phone", "upload-01", "a.log", total, 2 * step as u64, &content[2 * step..], 3).unwrap();
        assert!(done.complete);
        // The last chunk again, after completion and after another restart.
        let store = UploadStore::new(store.root.clone());
        assert!(send(&store, "phone", "upload-01", "a.log", total, 2 * step as u64, &content[2 * step..], 4).unwrap().complete);
        let stored = store.resolve(&store.claim("phone", "upload-01").unwrap().id).unwrap();
        assert_eq!(fs::read(&stored.path).unwrap(), content);
    }

    #[test]
    fn an_interrupted_rename_is_finished_by_the_next_chunk() {
        let (_temp, store) = temporary();
        send(&store, "phone", "upload-01", "a.txt", 5, 0, b"hel", 1).unwrap();
        let state = store.state();
        let (id, entry) = state.entries.iter().next().unwrap();
        fs::write(store.root.join(id).join(part_name(&entry.manifest.file)), b"hello").unwrap();
        drop(state);
        let store = UploadStore::new(store.root.clone());
        let resumed = send(&store, "phone", "upload-01", "a.txt", 5, 0, b"hello", 2).unwrap();
        assert!(resumed.complete);
        assert_eq!(fs::read(store.resolve(&store.claim("phone", "upload-01").unwrap().id).unwrap().path).unwrap(), b"hello");
    }

    #[test]
    fn sizes_and_the_device_total_are_limited() {
        let (_temp, store) = temporary();
        let code = |result: Result<AttachmentUploadPayload, UploadError>| result.unwrap_err().code;
        assert_eq!(code(send(&store, "phone", "upload-01", "a", MAX_ATTACHMENT_FILE_BYTES + 1, 0, b"a", 1)), "attachment_too_large");
        assert_eq!(code(send(&store, "phone", "upload-01", "a", 0, 0, b"", 1)), "attachment_empty");
        assert_eq!(code(send(&store, "phone", "upload-01", "a", 3, 0, b"abcd", 1)), "attachment_invalid");
        assert_eq!(code(send(&store, "phone", "upload-01", "a", 3, u64::MAX, b"a", 1)), "attachment_invalid");
        assert_eq!(code(send(&store, "phone", "upload-01", "a", MAX_ATTACHMENT_FILE_BYTES, 0, &vec![0; ATTACHMENT_CHUNK_BYTES + 1], 1)), "attachment_invalid");
        for id in ["short", "../../../etc", "with space", &"x".repeat(65)] {
            assert_eq!(code(send(&store, "phone", id, "a", 1, 0, b"a", 1)), "attachment_invalid", "{id}");
        }
        assert!(!store.root.exists(), "a refused upload leaves nothing");

        for index in 0..40 {
            send(&store, "phone", &format!("upload-{index:02}"), "a", MAX_ATTACHMENT_FILE_BYTES, 0, b"a", 1).unwrap();
        }
        assert_eq!(code(send(&store, "phone", "upload-99", "a", 1, 0, b"a", 1)), "attachment_quota_exceeded");
        // Another device has its own total; a removed upload frees its share.
        send(&store, "tablet", "upload-99", "a", 1, 0, b"a", 1).unwrap();
        assert!(store.discard("phone", "upload-00").unwrap());
        assert!(!store.discard("phone", "upload-00").unwrap(), "removing twice is not an error");
        send(&store, "phone", "upload-99", "a", 1, 0, b"a", 1).unwrap();
    }

    #[test]
    fn names_never_reach_the_file_system() {
        let (temp, store) = temporary();
        let outside = temp.path().join("outside.txt");
        fs::write(&outside, "untouched").unwrap();
        let names = [
            ("日志 100%.log", "日志 100%.log", "log"),
            ("../../../outside.txt", "outside.txt", "txt"),
            ("..\\..\\outside.txt", "outside.txt", "txt"),
            ("a\u{0}b\nc\u{202e}.PDF", "abc.PDF", "pdf"),
            ("..", "file", "bin"),
            ("run.exe", "run.exe", "bin"),
            ("name.txt/../../x.sh", "x.sh", "bin"),
        ];
        for (index, (given, shown, extension)) in names.iter().enumerate() {
            let id = whole(&store, "phone", &format!("upload-{index:02}"), given, 1);
            let file = store.resolve(&id).unwrap();
            assert_eq!(file.name, *shown);
            assert_eq!(file.path.extension().unwrap(), *extension);
            assert_eq!(file.path.parent().unwrap(), fs::canonicalize(store.root.join(&id)).unwrap());
            assert!(valid_stored_name(file.path.file_name().unwrap().to_str().unwrap()));
        }
        let long = display_name(&format!("{}.log", "长".repeat(300)));
        assert_eq!(long.chars().count(), MAX_NAME_CHARS);
        assert!(long.ends_with("….log"));
        assert_eq!(fs::read_to_string(&outside).unwrap(), "untouched");
        let top: Vec<_> = fs::read_dir(temp.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        assert_eq!(top.len(), 2, "only the upload directory was added: {top:?}");
    }

    #[cfg(unix)]
    #[test]
    fn storage_is_private_and_follows_no_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let mode = |path: &Path| fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777;
        let (temp, store) = temporary();
        send(&store, "phone", "upload-01", "a.txt", 5, 0, b"he", 1).unwrap();
        let id = store.state().entries.keys().next().unwrap().clone();
        let directory = store.root.join(&id);
        assert_eq!((mode(&store.root), mode(&directory)), (0o700, 0o700));
        for entry in fs::read_dir(&directory).unwrap() {
            assert_eq!(mode(&entry.unwrap().path()), 0o600);
        }

        // The partial file is replaced by a link: nothing is written through it.
        let victim = temp.path().join("victim");
        fs::write(&victim, "he").unwrap();
        let file = store.state().entries[&id].manifest.file.clone();
        let part = directory.join(part_name(&file));
        fs::remove_file(&part).unwrap();
        symlink(&victim, &part).unwrap();
        assert!(send(&store, "phone", "upload-01", "a.txt", 5, 2, b"llo", 1).is_err());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "he");

        // A file that already stands at the target is not overwritten.
        fs::remove_file(&part).unwrap();
        fs::write(&part, "he").unwrap();
        fs::write(directory.join(&file), "other").unwrap();
        assert!(send(&store, "phone", "upload-01", "a.txt", 5, 2, b"llo", 1).is_err());
        assert_eq!(fs::read_to_string(directory.join(&file)).unwrap(), "other");

        // A finished file swapped for a link is not handed out.
        let done = whole(&store, "phone", "upload-02", "b.txt", 1);
        let path = store.resolve(&done).unwrap().path;
        assert_eq!(mode(&path), 0o600);
        fs::remove_file(&path).unwrap();
        fs::write(&victim, "hello").unwrap();
        symlink(&victim, &path).unwrap();
        assert_eq!(store.resolve(&done).unwrap_err().code, "attachment_not_found");
        store.discard("phone", "upload-02").unwrap();
        assert!(victim.exists(), "removing an upload does not follow its link");

        // The root itself is a link: refused.
        let real = temp.path().join("real");
        fs::create_dir(&real).unwrap();
        let linked = temp.path().join("linked");
        symlink(&real, &linked).unwrap();
        assert!(send(&UploadStore::new(linked), "phone", "upload-01", "a", 1, 0, b"a", 1).is_err());
        assert_eq!(fs::read_dir(&real).unwrap().count(), 0);
    }

    #[test]
    fn an_upload_belongs_to_its_device_and_one_conversation() {
        let (_temp, store) = temporary();
        let id = whole(&store, "phone", "upload-01", "a.txt", 1);
        assert_eq!(store.claim("tablet", "upload-01").unwrap_err().code, "attachment_not_found");
        assert!(!store.discard("tablet", "upload-01").unwrap());

        let ids = vec![id.clone()];
        assert_eq!(store.bind(&ids, &owner("s1", None)).unwrap(), ids);
        assert!(store.bind(&ids, &owner("s1", None)).unwrap().is_empty(), "sent again in the same conversation");
        assert_eq!(store.bind(&ids, &owner("s2", None)).unwrap_err().code, "attachment_already_sent");
        assert_eq!(store.discard("phone", "upload-01").unwrap_err().code, "attachment_already_sent");
        // The message failed: the file can be sent elsewhere or removed.
        store.release(&ids);
        assert_eq!(store.bind(&ids, &owner("s2", None)).unwrap(), ids);
    }

    #[test]
    fn unsent_uploads_leave_after_a_day_and_sent_ones_seven_days_after_closing() {
        let (_temp, store) = temporary();
        let none = HashSet::new();
        let start = 1_000_000;
        whole(&store, "phone", "upload-01", "unsent.txt", start);
        let sent = whole(&store, "phone", "upload-02", "sent.txt", start);
        store.bind(std::slice::from_ref(&sent), &owner("s1", Some("n1"))).unwrap();
        let open = [owner("s1", Some("n1"))];

        assert_eq!(store.sweep(start + DAY - 1, &open, &none), 0);
        assert_eq!(store.sweep(start + DAY, &open, &none), 1);
        assert_eq!(store.claim("phone", "upload-01").unwrap_err().code, "attachment_not_found");
        // Open for a month: it stays.
        assert_eq!(store.sweep(start + 30 * DAY, &open, &none), 0);

        let closed = start + 31 * DAY;
        store.close_session("s1", closed);
        // The dates survive a restart.
        let store = UploadStore::new(store.root.clone());
        assert_eq!(store.sweep(closed + 7 * DAY - 1, &[], &none), 0);
        // A prompt that still waits keeps its file past the date.
        assert_eq!(store.sweep(closed + 8 * DAY, &[], &HashSet::from([sent.clone()])), 0);
        assert!(store.resolve(&sent).is_ok());
        assert_eq!(store.sweep(closed + 8 * DAY, &[], &none), 1);
        assert!(!store.root.join(&sent).exists());
    }

    #[test]
    fn a_restored_conversation_takes_its_files_along() {
        let (_temp, store) = temporary();
        let none = HashSet::new();
        let id = whole(&store, "phone", "upload-01", "a.txt", 1);
        store.bind(std::slice::from_ref(&id), &owner("old", None)).unwrap();
        store.note_native("old", "n1");
        store.move_session("old", &owner("new", Some("n1")));
        // The old record is forgotten afterwards: that closes nothing.
        store.close_session("old", 5);
        assert_eq!(store.sweep(400 * DAY, &[owner("new", Some("n1"))], &none), 0);

        // Closed, then continued from the history under a third id in time.
        store.close_session("new", 400 * DAY);
        assert_eq!(store.sweep(406 * DAY, &[owner("third", Some("n1"))], &none), 0);
        assert_eq!(store.sweep(500 * DAY, &[owner("third", Some("n1"))], &none), 0);
        // Another CLI's session with the same number is not this one.
        let other = Owner { tool_id: "claude".into(), ..owner("x", Some("n1")) };
        assert_eq!(store.sweep(500 * DAY, std::slice::from_ref(&other), &none), 0, "seven days start now");
        assert_eq!(store.sweep(507 * DAY, &[other], &none), 1);
    }

    #[test]
    fn deleting_the_history_removes_files_at_once_except_queued_ones() {
        let (_temp, store) = temporary();
        let gone = whole(&store, "phone", "upload-01", "a.txt", 1);
        let waiting = whole(&store, "phone", "upload-02", "b.txt", 1);
        let other = whole(&store, "phone", "upload-03", "c.txt", 1);
        store.bind(&[gone.clone(), waiting.clone()], &owner("s1", Some("n1"))).unwrap();
        store.bind(std::slice::from_ref(&other), &owner("s2", Some("n2"))).unwrap();
        assert_eq!(store.delete_history("claude", "n1", &HashSet::new()), 0);
        assert_eq!(store.delete_history("codex", "n1", &HashSet::from([waiting.clone()])), 1);
        assert!(!store.root.join(&gone).exists());
        assert!(store.resolve(&waiting).is_ok() && store.resolve(&other).is_ok());
    }

    #[test]
    fn leftovers_of_an_interrupted_creation_are_removed_and_strangers_kept() {
        let (_temp, store) = temporary();
        whole(&store, "phone", "upload-01", "a.txt", 1);
        let broken = store.root.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&broken).unwrap();
        let stranger = store.root.join("notes");
        fs::create_dir(&stranger).unwrap();
        let now = crate::mobile_remote::storage::unix_now_secs();
        store.sweep(now, &[], &HashSet::new());
        assert!(broken.exists(), "a new directory may still be in use");
        store.sweep(now + 2 * DAY, &[], &HashSet::new());
        assert!(!broken.exists() && stranger.exists());
    }
}
