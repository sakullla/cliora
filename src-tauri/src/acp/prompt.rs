//! What one prompt turn sends: the user's text and its attachments.
//!
//! - An image is sent as an `image` block only when the agent declared the
//!   image prompt capability, within a count and a size limit, and only in a
//!   few common formats. The host checks again what the view already checked.
//! - A file inside the session directory is embedded as a `resource` (its
//!   text) when the agent declared embedded context and the file is small UTF-8
//!   text, and otherwise referenced as a `resource_link`. A file outside the
//!   directory needs the same approval as an agent's own read (`access`), and
//!   Cliora's own data is refused whatever was granted (`safe_fs`).
//!
//! - An image file the user drops on the composer (a desktop drop delivers
//!   paths, not bytes) is read here so the tray can preview it and send it as
//!   an `image` block like a pasted one: same capability, formats and size
//!   limit, the file header must match its extension, and a file outside the
//!   directory needs the same approval.
//!
//! - A file a paired phone uploaded is named by the upload store's own id. The
//!   user attached it from a device with control permission, so sending it opens
//!   no approval card; the agent gains no grant from it and asks as usual when
//!   it reads the file itself later. It is shown and linked by its own name.
//!
//! The timeline keeps only labels: image data and file contents never enter
//! the snapshot.

use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::access::AccessKind;
use super::timeline::AcpAttachmentLabel;
use super::{guard, Session};
use crate::mobile_remote::attachments::{self, StoredFile};
use crate::safe_fs::{self, Expect};

/// The most images one prompt carries.
pub const MAX_IMAGES: usize = 8;
/// The largest image, decoded.
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
/// The most recordings one prompt carries.
pub const MAX_AUDIO: usize = 4;
/// The largest recording, decoded.
pub const MAX_AUDIO_BYTES: usize = 10 * 1024 * 1024;
/// The most files one prompt carries.
pub const MAX_FILES: usize = 32;
/// The largest file embedded as text; anything larger is linked.
pub const MAX_EMBEDDED_BYTES: u64 = 512 * 1024;
/// Image formats an agent is sent.
const IMAGE_TYPES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
/// Recording formats an agent is sent. Only when it declared the audio
/// capability: a recording is never sent to an agent that did not ask for one.
const AUDIO_TYPES: &[&str] = &["audio/wav", "audio/x-wav", "audio/mpeg", "audio/ogg", "audio/webm", "audio/mp4"];

/// One attachment of a prompt, as the view sends it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AcpAttachment {
    /// Image data the user pasted or dropped.
    Image { mime_type: String, data_base64: String },
    /// A recording the user attached. Sent only to an agent that declared
    /// accepting audio.
    Audio { mime_type: String, data_base64: String },
    /// A file: absolute, or relative to the session directory. `upload` is set
    /// for a file a paired phone uploaded: the store resolves it from that id
    /// and `path` is not read. Kept beside `path` so that an older version
    /// reading a saved queue still sees an ordinary file.
    File { path: String, upload: Option<AcpUploadRef> },
}

/// An uploaded file (`mobile_remote::attachments`): the store's id and the
/// file's own name.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpUploadRef {
    pub id: String,
    pub name: String,
}

impl AcpAttachment {
    pub(crate) fn upload_id(&self) -> Option<&str> {
        match self {
            Self::File { upload: Some(upload), .. } => Some(&upload.id),
            _ => None,
        }
    }

    /// The name of a file attachment before it is resolved.
    pub(super) fn file_name(path: &str, upload: Option<&AcpUploadRef>) -> String {
        upload.map_or_else(|| path.replace('\\', "/"), |upload| upload.name.clone())
    }
}

fn stored_upload(upload: &AcpUploadRef) -> Result<StoredFile, String> {
    attachments::store()
        .and_then(|store| store.resolve(&upload.id))
        .map_err(|error| format!("无法附带文件 {}：{}", upload.name, error.detail))
}

/// The media type a file reference announces, for the common text formats.
fn file_mime(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "toml" => "application/toml",
        "yaml" | "yml" => "application/yaml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "csv" => "text/csv",
        "xml" => "application/xml",
        "js" | "mjs" | "cjs" | "jsx" => "text/javascript",
        "ts" | "tsx" | "mts" | "cts" => "text/x-typescript",
        "rs" => "text/x-rust",
        "py" => "text/x-python",
        "go" => "text/x-go",
        "sh" => "application/x-sh",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        _ => return None,
    })
}

/// An image file read for the composer's tray. The view turns it into the
/// same image attachment a paste produces.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpImageFile {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
    pub size: u64,
}

/// The image format a file's extension names, among those an agent is sent.
pub fn image_type_of(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// Whether `bytes` start with the header of `mime`.
pub fn image_header_matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// Whether `bytes` look like the recording format `mime` names. A container
/// header is checked where the format has one; a format without a reliable
/// header is accepted on its declared type alone.
pub fn audio_header_matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "audio/wav" | "audio/x-wav" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WAVE",
        "audio/ogg" => bytes.starts_with(b"OggS"),
        "audio/webm" => bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]),
        "audio/mp4" => bytes.len() >= 12 && &bytes[4..8] == b"ftyp",
        "audio/mpeg" => bytes.starts_with(b"ID3") || bytes.first().is_some_and(|byte| *byte == 0xff),
        _ => false,
    }
}

fn too_large() -> String {
    format!("图片超过 {} MiB 上限", MAX_IMAGE_BYTES / (1024 * 1024))
}

/// A `file://` URI for a path the user knows (no verbatim prefix).
fn file_uri(path: &Path) -> Result<String, String> {
    let display = PathBuf::from(safe_fs::display(path));
    url::Url::from_file_path(&display)
        .map(|url| url.to_string())
        .map_err(|()| "无法为该文件生成地址".to_string())
}

impl Session {
    /// Refuse what can be refused before a turn exists: counts, the image and
    /// audio capability, formats and sizes, and malformed media data.
    pub(super) fn check_attachments(&self, attachments: &[AcpAttachment]) -> Result<(), String> {
        let images = attachments.iter().filter(|item| matches!(item, AcpAttachment::Image { .. })).count();
        let recordings = attachments.iter().filter(|item| matches!(item, AcpAttachment::Audio { .. })).count();
        let files = attachments.len() - images - recordings;
        if images > MAX_IMAGES {
            return Err(format!("一次最多附带 {MAX_IMAGES} 张图片"));
        }
        if recordings > MAX_AUDIO {
            return Err(format!("一次最多附带 {MAX_AUDIO} 段录音"));
        }
        if files > 0 && !self.is_local() { return Err("远程 ACP 与端点会话不读取本机路径附件".into()); }
        if files > MAX_FILES {
            return Err(format!("一次最多附带 {MAX_FILES} 个文件"));
        }
        if images > 0 && !guard(&self.agent).prompt_capabilities.image {
            return Err("该 agent 没有声明接受图片，不能附带图片".into());
        }
        if recordings > 0 && !guard(&self.agent).prompt_capabilities.audio {
            return Err("该 agent 没有声明接受音频，不能附带音频".into());
        }
        for attachment in attachments {
            match attachment {
                AcpAttachment::Image { mime_type, data_base64 } => {
                    if !IMAGE_TYPES.contains(&mime_type.as_str()) {
                        return Err("只支持 PNG、JPEG、GIF 或 WebP 图片".into());
                    }
                    // Checked on the encoded length first, so an oversized
                    // payload is never decoded.
                    if data_base64.len() / 4 * 3 > MAX_IMAGE_BYTES + 3 {
                        return Err(format!("图片超过 {} MiB 上限", MAX_IMAGE_BYTES / (1024 * 1024)));
                    }
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(data_base64.as_bytes())
                        .map_err(|_| "图片数据无效".to_string())?;
                    if bytes.is_empty() {
                        return Err("图片数据为空".into());
                    }
                    if bytes.len() > MAX_IMAGE_BYTES {
                        return Err(format!("图片超过 {} MiB 上限", MAX_IMAGE_BYTES / (1024 * 1024)));
                    }
                }
                AcpAttachment::Audio { mime_type, data_base64 } => {
                    if !AUDIO_TYPES.contains(&mime_type.as_str()) {
                        return Err("只支持 WAV、MP3、OGG、WebM 或 MP4 音频".into());
                    }
                    if data_base64.len() / 4 * 3 > MAX_AUDIO_BYTES + 3 {
                        return Err(format!("音频超过 {} MiB 上限", MAX_AUDIO_BYTES / (1024 * 1024)));
                    }
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(data_base64.as_bytes())
                        .map_err(|_| "音频数据无效".to_string())?;
                    if bytes.is_empty() {
                        return Err("音频数据为空".into());
                    }
                    if bytes.len() > MAX_AUDIO_BYTES {
                        return Err(format!("音频超过 {} MiB 上限", MAX_AUDIO_BYTES / (1024 * 1024)));
                    }
                    if !audio_header_matches(mime_type, &bytes) {
                        return Err("音频内容与声明的格式不符".into());
                    }
                }
                AcpAttachment::File { upload: Some(upload), .. } => {
                    stored_upload(upload)?;
                }
                AcpAttachment::File { path, upload: None } => {
                    if path.trim().is_empty() {
                        return Err("附件文件路径为空".into());
                    }
                }
            }
        }
        Ok(())
    }

    /// Check that each file can at least be linked before interrupting a turn.
    /// Do not read contents or authorize outside paths here. file_block resolves
    /// the path again and handles approval under the new turn.
    pub(super) fn preflight_guide_attachments(&self, attachments: &[AcpAttachment]) -> Result<(), String> {
        self.check_attachments(attachments)?;
        for attachment in attachments {
            if let AcpAttachment::File { path, upload: None } = attachment {
                let target = safe_fs::resolve_target(&self.directory, &self.requested_path(path), Expect::File)
                    .map_err(|error| format!("无法附带文件 {path}：{error}"))?;
                file_uri(target.path())?;
            }
        }
        Ok(())
    }

    /// The prompt's content blocks and the labels the timeline shows. Runs
    /// under the turn: a file outside the directory waits for its approval.
    pub(super) fn prompt_blocks(
        &self,
        text: &str,
        attachments: &[AcpAttachment],
    ) -> Result<(Vec<Value>, Vec<AcpAttachmentLabel>), String> {
        let mut blocks = Vec::new();
        let mut labels = Vec::new();
        if !text.is_empty() {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        let embed = guard(&self.agent).prompt_capabilities.embedded_context;
        for attachment in attachments {
            match attachment {
                AcpAttachment::Image { mime_type, data_base64 } => {
                    blocks.push(json!({ "type": "image", "mimeType": mime_type, "data": data_base64 }));
                    labels.push(AcpAttachmentLabel { kind: "image", name: mime_type.clone(), delivery: None });
                }
                AcpAttachment::Audio { mime_type, data_base64 } => {
                    // Only reached when the agent declared audio: the check ran
                    // before the turn existed.
                    blocks.push(json!({ "type": "audio", "mimeType": mime_type, "data": data_base64 }));
                    labels.push(AcpAttachmentLabel { kind: "audio", name: mime_type.clone(), delivery: None });
                }
                AcpAttachment::File { path, upload } => {
                    let (block, label) = match upload {
                        Some(upload) => {
                            let file = stored_upload(upload)?;
                            content_block(&file.path, file.size, file.name.clone(), file.name, embed)?
                        }
                        None => self.file_block(path, embed)?,
                    };
                    blocks.push(block);
                    labels.push(label);
                }
            }
        }
        Ok((blocks, labels))
    }

    /// A requested path: absolute, or relative to the session directory.
    fn requested_path(&self, requested: &str) -> PathBuf {
        let given = Path::new(requested);
        // Relative to the directory as the user knows it: a canonical (verbatim)
        // session directory would not accept a joined `/`-separated path.
        let base = PathBuf::from(safe_fs::display(&self.directory));
        if given.is_absolute() {
            given.to_path_buf()
        } else {
            base.join(requested.replace('/', std::path::MAIN_SEPARATOR_STR))
        }
    }

    /// Read an image file the user dropped or picked, for the tray's preview
    /// and an `image` block. Works for local, remote SSH and endpoint sessions
    /// (the image is sent inline as base64 bytes, never as a local path); remote
    /// and endpoint sessions require an absolute local path and authorize every
    /// read through the user's outside-directory approval flow. Refused, with
    /// the reason, when the agent did not declare images, the format is not one
    /// an agent is sent, the header does not match the extension or the file is
    /// over the limit. Everything that can be refused is refused before an
    /// approval card is opened.
    pub(super) fn read_image(&self, requested: &str) -> Result<AcpImageFile, String> {
        if requested.trim().is_empty() {
            return Err("图片路径为空".into());
        }
        if guard(&self.writer).is_none() {
            return Err("会话已结束".into());
        }
        if !guard(&self.agent).prompt_capabilities.image {
            return Err("该 agent 没有声明接受图片，不能附带图片".into());
        }
        let local = self.is_local();
        let requested_path = if local {
            self.requested_path(requested)
        } else {
            PathBuf::from(requested)
        };
        let mime = image_type_of(&requested_path).ok_or("只支持 PNG、JPEG、GIF 或 WebP 图片")?;
        let failed = |error: String| format!("无法附带图片 {requested}：{error}");
        // Size first: nobody is asked about a file that would be refused.
        let target_path = if local {
            safe_fs::resolve_target(&self.directory, &requested_path, Expect::File)
                .map_err(failed)?
                .path()
                .to_path_buf()
        } else {
            safe_fs::resolve_local_target(&requested_path, Expect::File).map_err(failed)?
        };
        let size = std::fs::metadata(&target_path).map_err(|error| failed(error.to_string()))?.len();
        if size > MAX_IMAGE_BYTES as u64 {
            return Err(too_large());
        }
        let (path, _) = if local {
            self.approve_user_path(AccessKind::Read, Expect::File, &requested_path, requested)
                .map_err(failed)?
        } else {
            self.approve_local_user_path(AccessKind::Read, Expect::File, &requested_path, requested)
                .map_err(failed)?
        };
        let file = std::fs::File::open(&path).map_err(|error| failed(error.to_string()))?;
        // Bounded: a file that grew after the check is still refused.
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| failed(error.to_string()))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(too_large());
        }
        if bytes.is_empty() {
            return Err("图片文件为空".into());
        }
        if !image_header_matches(mime, &bytes) {
            return Err("文件内容与扩展名不符，不是有效的图片".into());
        }
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or(requested).to_owned();
        Ok(AcpImageFile {
            name,
            mime_type: mime.to_owned(),
            size: bytes.len() as u64,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        })
    }

    /// Read a relative image file strictly inside a local session's workspace
    /// directory for Markdown preview.
    ///
    /// Security & confinement contract:
    /// - Local sessions only: SSH and Endpoint sessions are refused immediately
    ///   without touching the local filesystem.
    /// - Relative paths only: empty paths, absolute paths (Unix, Windows drive
    ///   or UNC), URI schemes (`file://`, etc.) and any `..` traversal component
    ///   are refused before any filesystem lookup.
    /// - No symlinks: every path component inside the canonical session root
    ///   (intermediate directories and the target file itself) is checked with
    ///   `symlink_metadata` and rejected if it is a symlink; the resolved path
    ///   must also classify strictly as `safe_fs::Resolved::Inside`.
    /// - Never calls `approve_user_path`, never opens approval cards and never
    ///   auto-approves under YOLO or session read grants.
    /// - Does NOT gate on `prompt_capabilities.image` or `writer.is_some()`, so
    ///   Markdown previews work for text-only agents and ended sessions alike.
    pub(super) fn read_workspace_image(&self, requested: &str) -> Result<AcpImageFile, String> {
        if !self.is_local() {
            return Err("远程 ACP 与端点会话不支持预览工作区图片".into());
        }
        let trimmed = requested.trim();
        if trimmed.is_empty() {
            return Err("图片路径为空".into());
        }
        if trimmed.len() > 32 * 1024 || trimmed.chars().any(char::is_control) {
            return Err("图片路径包含无效字符或过长".into());
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("file:") || trimmed.contains("://") {
            return Err("只支持工作区内的相对路径".into());
        }
        let raw_bytes = trimmed.as_bytes();
        let has_windows_drive = raw_bytes.len() >= 2 && raw_bytes[0].is_ascii_alphabetic() && raw_bytes[1] == b':';
        if trimmed.starts_with('/') || trimmed.starts_with('\\') || has_windows_drive {
            return Err("只支持工作区内的相对路径".into());
        }
        for component in Path::new(trimmed).components() {
            match component {
                std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                    return Err("只支持工作区内的相对路径".into());
                }
                std::path::Component::ParentDir => {
                    return Err("不允许通过上级目录路径访问工作区外图片".into());
                }
                std::path::Component::CurDir | std::path::Component::Normal(_) => {}
            }
        }
        let mut rel_components: Vec<&str> = Vec::new();
        for segment in trimmed.split(['/', '\\']) {
            match segment {
                "" | "." => continue,
                ".." => return Err("不允许通过上级目录路径访问工作区外图片".into()),
                name => rel_components.push(name),
            }
        }
        if rel_components.is_empty() {
            return Err("图片路径为空".into());
        }
        let mut rel_path = PathBuf::new();
        for name in &rel_components {
            rel_path.push(name);
        }
        let mime = image_type_of(&rel_path).ok_or("只支持 PNG、JPEG、GIF 或 WebP 图片")?;
        let failed = |error: String| format!("无法预览图片 {requested}：{error}");

        let canonical_root = safe_fs::canonical_root(&self.directory).map_err(failed)?;
        let mut walk = canonical_root.clone();
        for (idx, name) in rel_components.iter().enumerate() {
            walk.push(name);
            let metadata = std::fs::symlink_metadata(&walk).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    failed("文件不存在".into())
                } else {
                    failed(error.to_string())
                }
            })?;
            if metadata.file_type().is_symlink() {
                return Err(failed("不支持读取符号链接".into()));
            }
            let is_last = idx + 1 == rel_components.len();
            if is_last {
                if !metadata.file_type().is_file() {
                    return Err(failed("目标不是普通文件".into()));
                }
            } else if !metadata.file_type().is_dir() {
                return Err(failed("上级路径不是目录".into()));
            }
        }

        let display_base = PathBuf::from(safe_fs::display(&canonical_root));
        let candidate = display_base.join(&rel_path);
        let path = match safe_fs::resolve_target(&self.directory, &candidate, Expect::File).map_err(failed)? {
            safe_fs::Resolved::Inside(path) => path,
            safe_fs::Resolved::Outside(_) => {
                return Err(failed("路径位于工作区目录外，已拒绝预览".into()));
            }
        };
        let size = std::fs::metadata(&path).map_err(|error| failed(error.to_string()))?.len();
        if size > MAX_IMAGE_BYTES as u64 {
            return Err(too_large());
        }
        let file = std::fs::File::open(&path).map_err(|error| failed(error.to_string()))?;
        let file_meta = file.metadata().map_err(|error| failed(error.to_string()))?;
        if !file_meta.is_file() {
            return Err(failed("目标不是普通文件".into()));
        }
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| failed(error.to_string()))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(too_large());
        }
        if bytes.is_empty() {
            return Err("图片文件为空".into());
        }
        if !image_header_matches(mime, &bytes) {
            return Err("文件内容与扩展名不符，不是有效的图片".into());
        }
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or(trimmed).to_owned();
        Ok(AcpImageFile {
            name,
            mime_type: mime.to_owned(),
            size: bytes.len() as u64,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        })
    }

    /// One file as a content block: embedded text or a link.
    fn file_block(&self, requested: &str, embed: bool) -> Result<(Value, AcpAttachmentLabel), String> {
        let requested_path = self.requested_path(requested);
        let (path, _) = self
            .approve_path(AccessKind::Read, Expect::File, None, &requested_path, None)
            .map_err(|error| format!("无法附带文件 {requested}：{error}"))?;
        let metadata = std::fs::metadata(&path).map_err(|error| format!("无法读取文件 {requested}：{error}"))?;
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or(requested).to_owned();
        let shown = safe_fs::canonical_root(&self.directory)
            .ok()
            .and_then(|root| path.strip_prefix(&root).ok().map(|relative| relative.to_string_lossy().replace('\\', "/")))
            .unwrap_or_else(|| safe_fs::display(&path));
        content_block(&path, metadata.len(), name, shown, embed)
    }
}

/// A resolved file as a content block: embedded text or a link called `name`,
/// and its label `shown` in the timeline.
fn content_block(path: &Path, size: u64, name: String, shown: String, embed: bool) -> Result<(Value, AcpAttachmentLabel), String> {
    let uri = file_uri(path)?;
    let mime = file_mime(Path::new(&name));
    if embed && size <= MAX_EMBEDDED_BYTES {
        // Only text is embedded; anything else (binary, not UTF-8) is linked.
        if let Ok(text) = safe_fs::read_text(path, None, None, MAX_EMBEDDED_BYTES) {
            let mut resource = json!({ "uri": uri, "text": text });
            resource["mimeType"] = Value::String(mime.unwrap_or("text/plain").to_owned());
            return Ok((
                json!({ "type": "resource", "resource": resource }),
                AcpAttachmentLabel { kind: "file", name: shown, delivery: Some("embedded") },
            ));
        }
    }
    let mut link = json!({ "type": "resource_link", "uri": uri, "name": name, "size": size });
    if let Some(mime) = mime {
        link["mimeType"] = Value::String(mime.to_owned());
    }
    Ok((link, AcpAttachmentLabel { kind: "file", name: shown, delivery: Some("link") }))
}
