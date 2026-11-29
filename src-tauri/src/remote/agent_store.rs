//! On-demand remote agent artifact store:
//! - 5 supported remote target triples
//! - Cliora minisign verification + SHA-256 integrity check
//! - Self-contained `.tar.gz` / `.zip` archive parsing (for both GitHub Release
//!   downloads and manual offline import)
//! - Bounded local cache retaining at most the latest 2 versions
//! - Debug-only local development binary override (`#[cfg(debug_assertions)]`)

use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use base64::Engine;
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::agent_protocol::PROTOCOL_VERSION;
use super::operations::{self, Context, Kind};
use super::proxy;
use super::RemoteError;

/// Cliora official release minisign public key (same authority as `tauri.conf.json`).
pub const CLIORA_AGENT_PUBKEY: &str = "RWROyPP366MTgZ9ntphXBLrrJAshygDmdGUgI0pnN3D7gzT8yw03if6B";
pub const DEFAULT_RELEASE_BASE_URL: &str = "https://github.com/sakullla/cliora/releases";
pub const CACHE_RETENTION_VERSIONS: usize = 2;
pub const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_BINARY_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub const MAX_SIGNATURE_BYTES: u64 = 8 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Ord, PartialOrd)]
pub enum AgentTarget {
    LinuxX86_64,
    LinuxAarch64,
    MacosAarch64,
    MacosX86_64,
    WindowsX86_64,
}

impl AgentTarget {
    pub const ALL: [Self; 5] = [
        Self::LinuxX86_64,
        Self::LinuxAarch64,
        Self::MacosAarch64,
        Self::MacosX86_64,
        Self::WindowsX86_64,
    ];

    pub fn triple(self) -> &'static str {
        match self {
            Self::LinuxX86_64 => "x86_64-unknown-linux-musl",
            Self::LinuxAarch64 => "aarch64-unknown-linux-musl",
            Self::MacosAarch64 => "aarch64-apple-darwin",
            Self::MacosX86_64 => "x86_64-apple-darwin",
            Self::WindowsX86_64 => "x86_64-pc-windows-msvc",
        }
    }

    pub fn from_triple(value: &str) -> Option<Self> {
        match value.trim() {
            "x86_64-unknown-linux-musl" => Some(Self::LinuxX86_64),
            "aarch64-unknown-linux-musl" => Some(Self::LinuxAarch64),
            "aarch64-apple-darwin" => Some(Self::MacosAarch64),
            "x86_64-apple-darwin" => Some(Self::MacosX86_64),
            "x86_64-pc-windows-msvc" => Some(Self::WindowsX86_64),
            _ => None,
        }
    }

    /// Map remote bootstrap `(system, arch)` probe tokens onto one of the 5 supported targets.
    pub fn from_probe(system: &str, arch: &str) -> Option<Self> {
        let sys = system.trim().to_ascii_lowercase();
        let cpu = arch.trim().to_ascii_lowercase();
        match (sys.as_str(), cpu.as_str()) {
            ("linux", "x86_64" | "amd64") => Some(Self::LinuxX86_64),
            ("linux", "aarch64" | "arm64") => Some(Self::LinuxAarch64),
            ("darwin" | "macos", "arm64" | "aarch64") => Some(Self::MacosAarch64),
            ("darwin" | "macos", "x86_64" | "amd64") => Some(Self::MacosX86_64),
            ("windows", "amd64" | "x86_64" | "x64") => Some(Self::WindowsX86_64),
            _ => None,
        }
    }

    pub fn is_windows(self) -> bool {
        matches!(self, Self::WindowsX86_64)
    }

    pub fn binary_name(self) -> &'static str {
        if self.is_windows() {
            "cliora-remote-agent.exe"
        } else {
            "cliora-remote-agent"
        }
    }

    pub fn archive_ext(self) -> &'static str {
        if self.is_windows() {
            "zip"
        } else {
            "tar.gz"
        }
    }

    pub fn archive_filename(self, version: &str) -> String {
        format!(
            "cliora-remote-agent_{version}_{}.{}",
            self.triple(),
            self.archive_ext()
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentArchiveManifest {
    pub version: String,
    pub protocol: u32,
    pub target: String,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRemoteAgentInfo {
    pub version: String,
    pub protocol: u32,
    pub target: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub cached_path: String,
    pub source: String,
    pub verified: bool,
}

#[derive(Clone, Debug)]
pub struct ResolvedAgent {
    pub target: AgentTarget,
    pub version: String,
    pub sha256: String,
    pub binary_path: PathBuf,
    pub bytes: Vec<u8>,
    pub source: &'static str,
}

#[derive(Clone, Debug)]
pub struct AgentStoreConfig {
    pub cache_root: PathBuf,
    pub expected_version: String,
    pub pubkey_b64: String,
    pub release_base_url: String,
    pub allow_download: bool,
    #[cfg(test)]
    pub dev_binary_override: Option<PathBuf>,
}

impl Default for AgentStoreConfig {
    fn default() -> Self {
        let cache_root = dirs::cache_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("cliora")
            .join("remote-agents");
        Self {
            cache_root,
            expected_version: env!("CARGO_PKG_VERSION").to_owned(),
            pubkey_b64: CLIORA_AGENT_PUBKEY.to_owned(),
            release_base_url: DEFAULT_RELEASE_BASE_URL.to_owned(),
            allow_download: true,
            #[cfg(test)]
            dev_binary_override: None,
        }
    }
}

impl AgentStoreConfig {
    pub fn release_page_url(&self) -> String {
        format!(
            "{}/tag/v{}",
            self.release_base_url.trim_end_matches('/'),
            self.expected_version
        )
    }

    pub fn download_url(&self, target: AgentTarget) -> String {
        format!(
            "{}/download/v{}/{}",
            self.release_base_url.trim_end_matches('/'),
            self.expected_version,
            target.archive_filename(&self.expected_version)
        )
    }

    fn target_cache_dir(&self, target: AgentTarget) -> PathBuf {
        self.cache_root
            .join(&self.expected_version)
            .join(target.triple())
    }
}

pub fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Domain-separated message signed by the Cliora release minisign key.
pub fn signed_manifest_message(version: &str, target: &str, sha256: &str) -> String {
    format!("cliora-remote-agent-v1 {version} {target} sha256:{sha256}\n")
}

/// Verify a minisign signature (either raw 4-line minisign text or base64-wrapped
/// minisign text as produced by `tauri signer`) against `pubkey_b64`.
pub fn verify_minisign(
    pubkey_b64: &str,
    version: &str,
    target: &str,
    digest: &str,
    signature_raw: &str,
) -> Result<(), String> {
    if !valid_sha256(digest) {
        return Err("Agent 校验和格式无效".into());
    }
    let trimmed = signature_raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SIGNATURE_BYTES as usize {
        return Err("Agent 签名内容无效或超出长度限制".into());
    }
    let signature = Signature::decode(trimmed)
        .or_else(|_| {
            let compact: String = trimmed.chars().filter(|ch| !ch.is_whitespace()).collect();
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(compact)
                .map_err(|_| minisign_verify::Error::InvalidEncoding)?;
            let utf8 = std::str::from_utf8(&decoded)
                .map_err(|_| minisign_verify::Error::InvalidEncoding)?;
            Signature::decode(utf8)
        })
        .map_err(|_| "Agent minisign 签名格式无效".to_owned())?;
    let pubkey = PublicKey::from_base64(pubkey_b64.trim())
        .map_err(|_| "内置 Agent 公钥无效".to_owned())?;
    let message = signed_manifest_message(version, target, digest);
    pubkey
        .verify(message.as_bytes(), &signature, false)
        .map_err(|_| "Agent minisign 签名校验失败，文件可能被篡改或非官方发布".to_owned())
}

struct VerifiedBundle {
    target: AgentTarget,
    manifest: AgentArchiveManifest,
    manifest_bytes: Vec<u8>,
    signature_bytes: Vec<u8>,
    binary_bytes: Vec<u8>,
}

fn normalized_entry_name(raw: &str) -> Result<Option<String>, String> {
    let cleaned = raw.replace('\\', "/");
    let path = Path::new(&cleaned);
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => continue,
            Component::Normal(segment) => {
                let text = segment
                    .to_str()
                    .ok_or_else(|| "归档内包含非 UTF-8 文件名".to_owned())?;
                if text.contains('\0') {
                    return Err("归档内包含非法空字符路径".into());
                }
                parts.push(text.to_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("归档内包含非法路径：{raw}"));
            }
        }
    }
    if parts.is_empty() {
        return Ok(None);
    }
    if parts.len() > 2 {
        return Err(format!("归档层级过深：{raw}"));
    }
    Ok(Some(parts.last().cloned().unwrap_or_default()))
}

struct RawArchiveEntries {
    manifest_bytes: Vec<u8>,
    signature_bytes: Vec<u8>,
    binary_name: String,
    binary_bytes: Vec<u8>,
}

fn extract_tar_gz(archive_bytes: &[u8]) -> Result<RawArchiveEntries, String> {
    let decoder = GzDecoder::new(Cursor::new(archive_bytes));
    let mut archive = tar::Archive::new(decoder);
    let mut manifest_bytes = None;
    let mut signature_bytes = None;
    let mut binary_entry: Option<(String, Vec<u8>)> = None;

    let entries = archive
        .entries()
        .map_err(|error| format!("无法解析 tar.gz 归档：{error}"))?;
    for entry_result in entries {
        let entry =
            entry_result.map_err(|error| format!("读取 tar.gz 条目失败：{error}"))?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_dir() {
            continue;
        }
        if !entry_type.is_file() {
            return Err("归档包含不允许的符号链接或特殊文件".into());
        }
        let path_raw = entry
            .path()
            .map_err(|error| format!("读取归档路径失败：{error}"))?
            .to_string_lossy()
            .into_owned();
        let Some(name) = normalized_entry_name(&path_raw)? else {
            continue;
        };
        let size = entry.size();
        match name.as_str() {
            "manifest.json" => {
                if size > MAX_MANIFEST_BYTES {
                    return Err("归档内 manifest.json 超出大小限制".into());
                }
                let mut buf = Vec::new();
                entry
                    .take(MAX_MANIFEST_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 manifest.json 失败：{error}"))?;
                if buf.len() as u64 > MAX_MANIFEST_BYTES {
                    return Err("归档内 manifest.json 超出大小限制".into());
                }
                manifest_bytes = Some(buf);
            }
            "manifest.json.sig" => {
                if size > MAX_SIGNATURE_BYTES {
                    return Err("归档内 manifest.json.sig 超出大小限制".into());
                }
                let mut buf = Vec::new();
                entry
                    .take(MAX_SIGNATURE_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 manifest.json.sig 失败：{error}"))?;
                if buf.len() as u64 > MAX_SIGNATURE_BYTES {
                    return Err("归档内 manifest.json.sig 超出大小限制".into());
                }
                signature_bytes = Some(buf);
            }
            "cliora-remote-agent" | "cliora-remote-agent.exe" => {
                if size > MAX_BINARY_BYTES {
                    return Err("归档内 Agent 二进制超出大小限制".into());
                }
                let mut buf = Vec::new();
                entry
                    .take(MAX_BINARY_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 Agent 二进制失败：{error}"))?;
                if buf.len() as u64 > MAX_BINARY_BYTES {
                    return Err("归档内 Agent 二进制超出大小限制".into());
                }
                binary_entry = Some((name, buf));
            }
            _ => {
                return Err(format!("归档包含未预期的文件：{name}"));
            }
        }
    }

    let manifest_bytes = manifest_bytes.ok_or_else(|| "归档缺少 manifest.json".to_owned())?;
    let signature_bytes =
        signature_bytes.ok_or_else(|| "归档缺少 manifest.json.sig".to_owned())?;
    let (binary_name, binary_bytes) =
        binary_entry.ok_or_else(|| "归档缺少 cliora-remote-agent 可执行文件".to_owned())?;

    Ok(RawArchiveEntries {
        manifest_bytes,
        signature_bytes,
        binary_name,
        binary_bytes,
    })
}

fn extract_zip(archive_bytes: &[u8]) -> Result<RawArchiveEntries, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(archive_bytes))
        .map_err(|error| format!("无法解析 zip 归档：{error}"))?;
    let mut manifest_bytes = None;
    let mut signature_bytes = None;
    let mut binary_entry: Option<(String, Vec<u8>)> = None;

    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|error| format!("读取 zip 条目失败：{error}"))?;
        if file.is_dir() {
            continue;
        }
        if file.is_symlink() {
            return Err("归档包含不允许的符号链接".into());
        }
        let Some(name) = normalized_entry_name(file.name())? else {
            continue;
        };
        let size = file.size();
        match name.as_str() {
            "manifest.json" => {
                if size > MAX_MANIFEST_BYTES {
                    return Err("归档内 manifest.json 超出大小限制".into());
                }
                let mut buf = Vec::new();
                file.take(MAX_MANIFEST_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 manifest.json 失败：{error}"))?;
                if buf.len() as u64 > MAX_MANIFEST_BYTES {
                    return Err("归档内 manifest.json 超出大小限制".into());
                }
                manifest_bytes = Some(buf);
            }
            "manifest.json.sig" => {
                if size > MAX_SIGNATURE_BYTES {
                    return Err("归档内 manifest.json.sig 超出大小限制".into());
                }
                let mut buf = Vec::new();
                file.take(MAX_SIGNATURE_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 manifest.json.sig 失败：{error}"))?;
                if buf.len() as u64 > MAX_SIGNATURE_BYTES {
                    return Err("归档内 manifest.json.sig 超出大小限制".into());
                }
                signature_bytes = Some(buf);
            }
            "cliora-remote-agent" | "cliora-remote-agent.exe" => {
                if size > MAX_BINARY_BYTES {
                    return Err("归档内 Agent 二进制超出大小限制".into());
                }
                let mut buf = Vec::new();
                file.take(MAX_BINARY_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("读取 Agent 二进制失败：{error}"))?;
                if buf.len() as u64 > MAX_BINARY_BYTES {
                    return Err("归档内 Agent 二进制超出大小限制".into());
                }
                binary_entry = Some((name, buf));
            }
            _ => {
                return Err(format!("归档包含未预期的文件：{name}"));
            }
        }
    }

    let manifest_bytes = manifest_bytes.ok_or_else(|| "归档缺少 manifest.json".to_owned())?;
    let signature_bytes =
        signature_bytes.ok_or_else(|| "归档缺少 manifest.json.sig".to_owned())?;
    let (binary_name, binary_bytes) =
        binary_entry.ok_or_else(|| "归档缺少 cliora-remote-agent 可执行文件".to_owned())?;

    Ok(RawArchiveEntries {
        manifest_bytes,
        signature_bytes,
        binary_name,
        binary_bytes,
    })
}

fn verify_archive_bytes(
    config: &AgentStoreConfig,
    archive_bytes: &[u8],
    expected_target: Option<AgentTarget>,
) -> Result<VerifiedBundle, String> {
    if archive_bytes.len() < 4 || archive_bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err("Agent 归档大小无效或超出 64 MiB 限制".into());
    }
    let entries = if archive_bytes.starts_with(&[0x1f, 0x8b]) {
        extract_tar_gz(archive_bytes)?
    } else if archive_bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04]) {
        extract_zip(archive_bytes)?
    } else {
        return Err("不支持的 Agent 归档格式（仅支持 .tar.gz 或 .zip）".into());
    };

    let manifest: AgentArchiveManifest = serde_json::from_slice(&entries.manifest_bytes)
        .map_err(|error| format!("manifest.json 格式无效：{error}"))?;
    if manifest.version != config.expected_version {
        return Err(format!(
            "Agent 版本不匹配：归档为 {}，当前 Cliora 需要 {}",
            manifest.version, config.expected_version
        ));
    }
    if manifest.protocol != PROTOCOL_VERSION {
        return Err(format!(
            "Agent 协议版本不兼容：归档为 {}，当前需要 {PROTOCOL_VERSION}",
            manifest.protocol
        ));
    }
    let target = AgentTarget::from_triple(&manifest.target)
        .ok_or_else(|| format!("不支持的 Agent 目标平台：{}", manifest.target))?;
    if let Some(expected) = expected_target {
        if target != expected {
            return Err(format!(
                "Agent 目标平台不匹配：归档为 {}，期望 {}",
                target.triple(),
                expected.triple()
            ));
        }
    }
    if entries.binary_name != target.binary_name() {
        return Err(format!(
            "归档可执行文件名与目标平台不匹配：{}（期望 {}）",
            entries.binary_name,
            target.binary_name()
        ));
    }
    let signature_text = std::str::from_utf8(&entries.signature_bytes)
        .map_err(|_| "manifest.json.sig 不是有效的 UTF-8 文本".to_owned())?;
    verify_minisign(
        &config.pubkey_b64,
        &manifest.version,
        &manifest.target,
        &manifest.sha256,
        signature_text,
    )?;

    let actual_digest = sha256_hex(&entries.binary_bytes);
    if actual_digest != manifest.sha256 {
        return Err("Agent 二进制 SHA-256 校验失败，文件已被篡改或损坏".into());
    }
    if entries.binary_bytes.is_empty() {
        return Err("Agent 二进制文件为空".into());
    }

    Ok(VerifiedBundle {
        target,
        manifest,
        manifest_bytes: entries.manifest_bytes,
        signature_bytes: entries.signature_bytes,
        binary_bytes: entries.binary_bytes,
    })
}

fn cache_write_lock() -> &'static Mutex<()> {
    static LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
    &LOCK
}

fn store_verified_bundle(
    config: &AgentStoreConfig,
    bundle: &VerifiedBundle,
) -> Result<PathBuf, String> {
    let _write_guard = cache_write_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let version_dir = config.cache_root.join(&bundle.manifest.version);
    let target_dir = version_dir.join(bundle.target.triple());
    let final_bin_path = target_dir.join(bundle.target.binary_name());

    // Fast path if another concurrent caller just cached the exact same verified bundle.
    if let Some(existing) = load_verified_cache_entry(config, bundle.target) {
        if existing.sha256 == bundle.manifest.sha256 {
            prune_old_versions(
                &config.cache_root,
                &bundle.manifest.version,
                CACHE_RETENTION_VERSIONS,
            );
            return Ok(existing.binary_path);
        }
    }

    fs::create_dir_all(&version_dir)
        .map_err(|error| format!("无法创建本机 Agent 缓存目录：{error}"))?;
    let staging = version_dir.join(format!(
        ".staging-{}-{}",
        bundle.target.triple(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&staging)
        .map_err(|error| format!("无法创建临时缓存目录：{error}"))?;

    let write_res = (|| -> Result<(), String> {
        let bin_path = staging.join(bundle.target.binary_name());
        fs::write(&bin_path, &bundle.binary_bytes)
            .map_err(|error| format!("写入缓存 Agent 二进制失败：{error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o700));
        }
        fs::write(staging.join("manifest.json"), &bundle.manifest_bytes)
            .map_err(|error| format!("写入缓存 manifest.json 失败：{error}"))?;
        fs::write(staging.join("manifest.json.sig"), &bundle.signature_bytes)
            .map_err(|error| format!("写入缓存 manifest.json.sig 失败：{error}"))?;
        Ok(())
    })();

    if let Err(error) = write_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }

    let finish_or_recheck = |staging_dir: &Path, error: String| -> Result<PathBuf, String> {
        let _ = fs::remove_dir_all(staging_dir);
        if let Some(existing) = load_verified_cache_entry(config, bundle.target) {
            if existing.sha256 == bundle.manifest.sha256 {
                prune_old_versions(
                    &config.cache_root,
                    &bundle.manifest.version,
                    CACHE_RETENTION_VERSIONS,
                );
                return Ok(existing.binary_path);
            }
        }
        Err(error)
    };

    if target_dir.exists() {
        let backup = version_dir.join(format!(
            ".old-{}-{}",
            bundle.target.triple(),
            uuid::Uuid::new_v4().simple()
        ));
        if fs::rename(&target_dir, &backup).is_ok() {
            if let Err(error) = fs::rename(&staging, &target_dir) {
                let _ = fs::rename(&backup, &target_dir);
                return finish_or_recheck(
                    &staging,
                    format!("替换本机 Agent 缓存目录失败：{error}"),
                );
            }
            let _ = fs::remove_dir_all(&backup);
        } else {
            let _ = fs::remove_dir_all(&target_dir);
            if let Err(error) = fs::rename(&staging, &target_dir) {
                return finish_or_recheck(
                    &staging,
                    format!("更新本机 Agent 缓存目录失败：{error}"),
                );
            }
        }
    } else if let Err(error) = fs::rename(&staging, &target_dir) {
        return finish_or_recheck(
            &staging,
            format!("落盘本机 Agent 缓存目录失败：{error}"),
        );
    }

    prune_old_versions(
        &config.cache_root,
        &bundle.manifest.version,
        CACHE_RETENTION_VERSIONS,
    );
    Ok(final_bin_path)
}

/// Retain at most `max_versions` version directories under `cache_root`,
/// always preserving `keep_version` and preferring the highest semver versions.
pub fn prune_old_versions(cache_root: &Path, keep_version: &str, max_versions: usize) {
    let Ok(entries) = fs::read_dir(cache_root) else {
        return;
    };
    let mut versions: Vec<(String, Option<semver::Version>, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let parsed = semver::Version::parse(&name).ok();
        versions.push((name, parsed, path));
    }
    if versions.len() <= max_versions {
        return;
    }
    versions.sort_by(|a, b| {
        let a_keep = a.0 == keep_version;
        let b_keep = b.0 == keep_version;
        b_keep
            .cmp(&a_keep)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.0.cmp(&a.0))
    });
    for (_, _, old_path) in versions.into_iter().skip(max_versions) {
        let _ = fs::remove_dir_all(old_path);
    }
}

fn load_verified_cache_entry(
    config: &AgentStoreConfig,
    target: AgentTarget,
) -> Option<ResolvedAgent> {
    let dir = config.target_cache_dir(target);
    let bin_path = dir.join(target.binary_name());
    let manifest_path = dir.join("manifest.json");
    let sig_path = dir.join("manifest.json.sig");
    let manifest_bytes = fs::read(&manifest_path).ok()?;
    let sig_text = fs::read_to_string(&sig_path).ok()?;
    let manifest: AgentArchiveManifest = serde_json::from_slice(&manifest_bytes).ok()?;
    if manifest.version != config.expected_version
        || manifest.protocol != PROTOCOL_VERSION
        || manifest.target != target.triple()
    {
        return None;
    }
    verify_minisign(
        &config.pubkey_b64,
        &manifest.version,
        &manifest.target,
        &manifest.sha256,
        &sig_text,
    )
    .ok()?;
    let binary_bytes = fs::read(&bin_path).ok()?;
    if binary_bytes.is_empty() || binary_bytes.len() as u64 > MAX_BINARY_BYTES {
        return None;
    }
    if sha256_hex(&binary_bytes) != manifest.sha256 {
        return None;
    }
    Some(ResolvedAgent {
        target,
        version: manifest.version,
        sha256: manifest.sha256,
        binary_path: bin_path,
        bytes: binary_bytes,
        source: "cache",
    })
}

#[cfg(debug_assertions)]
fn load_dev_override(
    config: &AgentStoreConfig,
    target: AgentTarget,
) -> Option<ResolvedAgent> {
    #[cfg(test)]
    if let Some(path) = config.dev_binary_override.as_ref() {
        if path.is_file() {
            if let Ok(bytes) = fs::read(path) {
                if !bytes.is_empty() && bytes.len() as u64 <= MAX_BINARY_BYTES {
                    return Some(ResolvedAgent {
                        target,
                        version: config.expected_version.clone(),
                        sha256: sha256_hex(&bytes),
                        binary_path: path.clone(),
                        bytes,
                        source: "dev_override",
                    });
                }
            }
        }
    }
    if let Ok(explicit) = std::env::var("CLIORA_REMOTE_AGENT_BIN") {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            if let Ok(bytes) = fs::read(&path) {
                if !bytes.is_empty() && bytes.len() as u64 <= MAX_BINARY_BYTES {
                    return Some(ResolvedAgent {
                        target,
                        version: config.expected_version.clone(),
                        sha256: sha256_hex(&bytes),
                        binary_path: path,
                        bytes,
                        source: "dev_override",
                    });
                }
            }
        }
    }
    if let Ok(dir_str) = std::env::var("CLIORA_REMOTE_AGENT_DEV_DIR") {
        let root = PathBuf::from(dir_str.trim());
        let candidates = [
            root.join(target.triple()).join(target.binary_name()),
            root.join(target.binary_name()),
        ];
        for path in candidates {
            if path.is_file() {
                if let Ok(bytes) = fs::read(&path) {
                    if !bytes.is_empty() && bytes.len() as u64 <= MAX_BINARY_BYTES {
                        return Some(ResolvedAgent {
                            target,
                            version: config.expected_version.clone(),
                            sha256: sha256_hex(&bytes),
                            binary_path: path,
                            bytes,
                            source: "dev_override",
                        });
                    }
                }
            }
        }
    }
    None
}

#[cfg(not(debug_assertions))]
fn load_dev_override(
    _config: &AgentStoreConfig,
    _target: AgentTarget,
) -> Option<ResolvedAgent> {
    None
}

fn format_proxy_url(endpoint: &proxy::Endpoint) -> String {
    let scheme = match endpoint.kind {
        proxy::Kind::Http => "http",
        proxy::Kind::Socks5 => "socks5h",
    };
    let host = endpoint
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host.contains(':') {
        format!("{scheme}://[{host}]:{}", endpoint.port)
    } else {
        format!("{scheme}://{host}:{}", endpoint.port)
    }
}

fn build_http_client_with_proxy(
    download_url: &str,
    timeout: Duration,
    settings: Option<&proxy::Settings>,
) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(15))
        .user_agent(format!("Cliora/{}", env!("CARGO_PKG_VERSION")));
    if let Some(settings) = settings {
        if let Ok(parsed) = url::Url::parse(download_url) {
            if let Some(host) = parsed.host_str() {
                if !settings.bypassed(host) {
                    let proxy_url = format_proxy_url(&settings.endpoint);
                    let req_proxy = reqwest::Proxy::all(&proxy_url)
                        .map_err(|error| format!("无法应用系统代理（{proxy_url}）：{error}"))?;
                    builder = builder.proxy(req_proxy);
                }
            }
        }
    }
    builder
        .build()
        .map_err(|error| format!("无法初始化下载客户端：{error}"))
}

fn build_http_client(
    download_url: &str,
    timeout: Duration,
) -> Result<reqwest::blocking::Client, String> {
    build_http_client_with_proxy(download_url, timeout, proxy::detect().as_ref())
}

fn download_archive_bytes(url: &str, timeout: Duration) -> Result<Vec<u8>, String> {
    let client = build_http_client(url, timeout)?;
    let response = client
        .get(url)
        .send()
        .map_err(|error| format!("下载远端 Agent 归档失败：{error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("下载远端 Agent 归档失败（HTTP {status}）"));
    }
    if let Some(length) = response.content_length() {
        if length > MAX_ARCHIVE_BYTES {
            return Err("远端 Agent 归档超出 64 MiB 大小限制".into());
        }
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_ARCHIVE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取远端 Agent 下载流失败：{error}"))?;
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err("远端 Agent 归档超出 64 MiB 大小限制".into());
    }
    Ok(bytes)
}

fn default_context() -> std::sync::Arc<Context> {
    operations::current().unwrap_or_else(|| Context::local(Kind::Read, DOWNLOAD_TIMEOUT))
}

/// Return the SHA-256 of an already-verified local agent for `target` without
/// triggering any network download. Used to attempt the zero-probe fast path.
pub fn cached_digest(config: &AgentStoreConfig, target: AgentTarget) -> Option<String> {
    if let Some(dev) = load_dev_override(config, target) {
        return Some(dev.sha256);
    }
    load_verified_cache_entry(config, target).map(|entry| entry.sha256)
}

/// Resolve a verified remote agent binary for `target`:
/// 1) Debug-only dev override (`#[cfg(debug_assertions)]`)
/// 2) Local verified cache (`<cache_root>/<version>/<target>/`)
/// 3) On-demand GitHub Release download + minisign verification + local cache write
pub fn resolve_agent(
    config: &AgentStoreConfig,
    target: AgentTarget,
    context: Option<&Context>,
) -> Result<ResolvedAgent, RemoteError> {
    let fallback_ctx;
    let ctx: &Context = match context {
        Some(explicit) => explicit,
        None => {
            fallback_ctx = default_context();
            fallback_ctx.as_ref()
        }
    };
    ctx.check()?;

    if let Some(dev) = load_dev_override(config, target) {
        return Ok(dev);
    }
    if let Some(cached) = load_verified_cache_entry(config, target) {
        return Ok(cached);
    }

    let release_url = config.release_page_url();
    if !config.allow_download {
        return Err(ctx.failure_with_agent(
            "agent_download_failed",
            &format!(
                "本机缓存未找到 {} 对应的已签名 Agent（版本 {}），且当前已禁用自动下载",
                target.triple(),
                config.expected_version
            ),
            Some(target.triple().to_owned()),
            Some(release_url),
        ));
    }

    let download_url = config.download_url(target);
    let timeout = ctx.remaining().min(DOWNLOAD_TIMEOUT).max(Duration::from_secs(1));
    let archive_bytes = download_archive_bytes(&download_url, timeout).map_err(|detail| {
        ctx.failure_with_agent(
            "agent_download_failed",
            &detail,
            Some(target.triple().to_owned()),
            Some(release_url.clone()),
        )
    })?;
    ctx.check()?;

    let bundle = verify_archive_bytes(config, &archive_bytes, Some(target)).map_err(|detail| {
        ctx.failure_with_agent(
            "agent_verify_failed",
            &detail,
            Some(target.triple().to_owned()),
            Some(release_url.clone()),
        )
    })?;

    let binary_path = store_verified_bundle(config, &bundle).map_err(|detail| {
        ctx.failure_with_agent(
            "agent_download_failed",
            &detail,
            Some(target.triple().to_owned()),
            Some(release_url),
        )
    })?;

    Ok(ResolvedAgent {
        target: bundle.target,
        version: bundle.manifest.version,
        sha256: bundle.manifest.sha256,
        binary_path,
        bytes: bundle.binary_bytes,
        source: "download",
    })
}

/// Manually import a locally supplied `.tar.gz` or `.zip` agent archive into
/// the verified local cache. Runs the exact same minisign, version, protocol,
/// target, and SHA-256 verification before writing anything to cache.
pub fn import_local_archive(
    config: &AgentStoreConfig,
    archive_path: &Path,
) -> Result<LocalRemoteAgentInfo, RemoteError> {
    let ctx = default_context();
    let release_url = config.release_page_url();
    let metadata = fs::metadata(archive_path).map_err(|error| {
        ctx.failure_with_agent(
            "agent_verify_failed",
            &format!("无法读取本地 Agent 归档文件：{error}"),
            None,
            Some(release_url.clone()),
        )
    })?;
    if !metadata.is_file() || metadata.len() > MAX_ARCHIVE_BYTES {
        return Err(ctx.failure_with_agent(
            "agent_verify_failed",
            "所选本地文件无效或超出 64 MiB 大小限制",
            None,
            Some(release_url.clone()),
        ));
    }
    let bytes = fs::read(archive_path).map_err(|error| {
        ctx.failure_with_agent(
            "agent_verify_failed",
            &format!("读取本地 Agent 归档失败：{error}"),
            None,
            Some(release_url.clone()),
        )
    })?;
    let bundle = verify_archive_bytes(config, &bytes, None).map_err(|detail| {
        ctx.failure_with_agent(
            "agent_verify_failed",
            &detail,
            None,
            Some(release_url.clone()),
        )
    })?;
    let size_bytes = bundle.binary_bytes.len() as u64;
    let binary_path = store_verified_bundle(config, &bundle).map_err(|detail| {
        ctx.failure_with_agent(
            "agent_verify_failed",
            &detail,
            Some(bundle.target.triple().to_owned()),
            Some(release_url),
        )
    })?;

    Ok(LocalRemoteAgentInfo {
        version: bundle.manifest.version,
        protocol: bundle.manifest.protocol,
        target: bundle.target.triple().to_owned(),
        sha256: bundle.manifest.sha256,
        size_bytes,
        cached_path: binary_path.to_string_lossy().into_owned(),
        source: "cache".into(),
        verified: true,
    })
}

/// List verified locally cached remote agent binaries matching `config.expected_version`.
pub fn list_local_agents(config: &AgentStoreConfig) -> Vec<LocalRemoteAgentInfo> {
    let mut items = Vec::new();
    for target in AgentTarget::ALL {
        if let Some(cached) = load_verified_cache_entry(config, target) {
            items.push(LocalRemoteAgentInfo {
                version: cached.version,
                protocol: PROTOCOL_VERSION,
                target: target.triple().to_owned(),
                sha256: cached.sha256,
                size_bytes: cached.bytes.len() as u64,
                cached_path: cached.binary_path.to_string_lossy().into_owned(),
                source: cached.source.to_owned(),
                verified: true,
            });
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use std::net::TcpListener;

    // Authentic Ed25519 minisign test keypair + signatures generated for version 0.4.189.
    const TEST_PUBKEY: &str = "RWQRIjNEVWZ3iCW03jCXMxfj4ZtLhjL47nAemOZMn4pQehOopvlm/edL";
    const TEST_VERSION: &str = "0.4.189";
    const LINUX_BINARY: &[u8] = b"fake-linux-agent-binary-v1";
    const LINUX_DIGEST: &str = "4fe57748658d6b9cbee5533af5dffb27b9c334451887186a477115daddc2e0d3";
    const LINUX_SIG_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIGNsaW9yYSB0ZXN0IGtleQpSVVFSSWpORVZXWjNpTGRHTlJIWER2QnByajNZZCtsaitDclZsZ1VldUV2U1hmdHRKUkZMb0d6RjduTm91SVJWZXhzU1kvZUsrM2wwZGF4MXNrOU9Gc1ZqK1pyNzREYnF5QTQ9CnRydXN0ZWQgY29tbWVudDogdGltZXN0YW1wOjE3OTUyMTIzMDEJZmlsZTptYW5pZmVzdC5qc29uCmFPOG5adCtvRDZDME1DNmxjTVZqZFk0MlhEZFh4dy93Q29FT3JYNmZhdzRhL3c4UGZrMS9zNFUrSHd1K2VtV0JHaXBwZEFZd2toaFR5T2Z3emcrU0RnPT0K";
    const WINDOWS_BINARY: &[u8] = b"fake-windows-agent-binary-v1";
    const WINDOWS_DIGEST: &str = "e5811f53fb5771c4b0cf04c32e1775bf82104c7f36023f9194cc64c93d43a5a2";
    const WINDOWS_SIG_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIGNsaW9yYSB0ZXN0IGtleQpSVVFSSWpORVZXWjNpRFRrM3NUQ3F5SUFDbllreFVVcm5PdEZTQk9sZ1JKQzJKYXpsbWYwYmZUVktnY21vWGF2d1JsejhMQmdOa09OaU15SE8xamFXQ1hEcjVBR3V0bXNNUVk9CnRydXN0ZWQgY29tbWVudDogdGltZXN0YW1wOjE3OTUyMTIzMDEJZmlsZTptYW5pZmVzdC5qc29uCk5wYmpXK1ZaZ2dWam5XOFIyeExVNnlqT3R4dzc2b0U0cGx5eUw5TWlxbGRDZGhOVVlQa3JCOWlzaEFJbmg3ek8wQWR0RFRXK2VvYVJVejZvdHB3dUFBPT0K";

    fn decode_sig(b64: &str) -> String {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        String::from_utf8(bytes).unwrap()
    }

    fn build_tar_gz(manifest: &AgentArchiveManifest, sig: &str, bin_name: &str, bin: &[u8]) -> Vec<u8> {
        let encoder = GzEncoder::new(Vec::new(), Compression::default());
        let mut tar = tar::Builder::new(encoder);

        let manifest_bytes = serde_json::to_vec(manifest).unwrap();
        let mut header = tar::Header::new_gnu();
        header.set_size(manifest_bytes.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, "manifest.json", Cursor::new(&manifest_bytes))
            .unwrap();

        let sig_bytes = sig.as_bytes();
        let mut header = tar::Header::new_gnu();
        header.set_size(sig_bytes.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, "manifest.json.sig", Cursor::new(sig_bytes))
            .unwrap();

        let mut header = tar::Header::new_gnu();
        header.set_size(bin.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(&mut header, bin_name, Cursor::new(bin))
            .unwrap();

        tar.into_inner().unwrap().finish().unwrap()
    }

    fn build_zip(manifest: &AgentArchiveManifest, sig: &str, bin_name: &str, bin: &[u8]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        writer.start_file("manifest.json", options).unwrap();
        writer
            .write_all(&serde_json::to_vec(manifest).unwrap())
            .unwrap();
        writer.start_file("manifest.json.sig", options).unwrap();
        writer.write_all(sig.as_bytes()).unwrap();
        writer.start_file(bin_name, options).unwrap();
        writer.write_all(bin).unwrap();
        writer.finish().unwrap().into_inner()
    }

    fn test_config(cache_root: PathBuf) -> AgentStoreConfig {
        AgentStoreConfig {
            cache_root,
            expected_version: TEST_VERSION.to_owned(),
            pubkey_b64: TEST_PUBKEY.to_owned(),
            release_base_url: "http://127.0.0.1:1/releases".to_owned(),
            allow_download: false,
            dev_binary_override: None,
        }
    }

    #[test]
    fn maps_supported_five_platforms_and_rejects_unsupported() {
        assert_eq!(AgentTarget::from_probe("Linux", "x86_64"), Some(AgentTarget::LinuxX86_64));
        assert_eq!(AgentTarget::from_probe("Linux", "aarch64"), Some(AgentTarget::LinuxAarch64));
        assert_eq!(AgentTarget::from_probe("Darwin", "arm64"), Some(AgentTarget::MacosAarch64));
        assert_eq!(AgentTarget::from_probe("Darwin", "x86_64"), Some(AgentTarget::MacosX86_64));
        assert_eq!(AgentTarget::from_probe("Windows", "AMD64"), Some(AgentTarget::WindowsX86_64));
        assert_eq!(AgentTarget::from_probe("Linux", "riscv64"), None);
        assert_eq!(AgentTarget::from_probe("FreeBSD", "amd64"), None);
        assert_eq!(AgentTarget::from_probe("Windows", "ARM64"), None);
    }

    #[test]
    fn builtin_cliora_pubkey_is_valid_minisign_key() {
        assert!(PublicKey::from_base64(CLIORA_AGENT_PUBKEY).is_ok());
    }

    #[test]
    fn verifies_manual_import_for_tar_gz_and_zip_and_rejects_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path().join("cache"));

        let linux_manifest = AgentArchiveManifest {
            version: TEST_VERSION.into(),
            protocol: PROTOCOL_VERSION,
            target: AgentTarget::LinuxX86_64.triple().into(),
            sha256: LINUX_DIGEST.into(),
        };
        let tar_gz = build_tar_gz(
            &linux_manifest,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            LINUX_BINARY,
        );
        let tar_path = dir.path().join("linux.tar.gz");
        fs::write(&tar_path, &tar_gz).unwrap();

        let imported = import_local_archive(&config, &tar_path).unwrap();
        assert_eq!(imported.target, AgentTarget::LinuxX86_64.triple());
        assert_eq!(imported.sha256, LINUX_DIGEST);
        assert!(imported.verified);

        // Also supports base64-wrapped signature inside zip for Windows.
        let win_manifest = AgentArchiveManifest {
            version: TEST_VERSION.into(),
            protocol: PROTOCOL_VERSION,
            target: AgentTarget::WindowsX86_64.triple().into(),
            sha256: WINDOWS_DIGEST.into(),
        };
        let zip_bytes = build_zip(
            &win_manifest,
            WINDOWS_SIG_B64,
            "cliora-remote-agent.exe",
            WINDOWS_BINARY,
        );
        let zip_path = dir.path().join("windows.zip");
        fs::write(&zip_path, &zip_bytes).unwrap();
        let imported_win = import_local_archive(&config, &zip_path).unwrap();
        assert_eq!(imported_win.target, AgentTarget::WindowsX86_64.triple());
        assert_eq!(imported_win.sha256, WINDOWS_DIGEST);

        // Offline resolve now hits local cache without any download.
        let resolved = resolve_agent(&config, AgentTarget::LinuxX86_64, None).unwrap();
        assert_eq!(resolved.source, "cache");
        assert_eq!(resolved.bytes, LINUX_BINARY);
        assert_eq!(list_local_agents(&config).len(), 2);

        // Tampered binary is rejected with agent_verify_failed.
        let tampered_tar = build_tar_gz(
            &linux_manifest,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            b"tampered-binary",
        );
        let tampered_path = dir.path().join("tampered.tar.gz");
        fs::write(&tampered_path, &tampered_tar).unwrap();
        let err = import_local_archive(&config, &tampered_path).unwrap_err();
        assert!(matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_verify_failed"));

        // Wrong version is rejected.
        let mut wrong_ver = linux_manifest.clone();
        wrong_ver.version = "0.4.188".into();
        let wrong_ver_tar = build_tar_gz(
            &wrong_ver,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            LINUX_BINARY,
        );
        let wrong_ver_path = dir.path().join("wrong-ver.tar.gz");
        fs::write(&wrong_ver_path, &wrong_ver_tar).unwrap();
        let err = import_local_archive(&config, &wrong_ver_path).unwrap_err();
        assert!(matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_verify_failed"));

        // Wrong pubkey (production Cliora key vs test signature) is rejected.
        let prod_config = AgentStoreConfig {
            pubkey_b64: CLIORA_AGENT_PUBKEY.into(),
            ..config.clone()
        };
        let err = import_local_archive(&prod_config, &tar_path).unwrap_err();
        assert!(matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_verify_failed"));

        // Wrong target for signature is rejected.
        let mut wrong_target = linux_manifest;
        wrong_target.target = AgentTarget::MacosAarch64.triple().into();
        let wrong_target_tar = build_tar_gz(
            &wrong_target,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            LINUX_BINARY,
        );
        let wrong_target_path = dir.path().join("wrong-target.tar.gz");
        fs::write(&wrong_target_path, &wrong_target_tar).unwrap();
        let err = import_local_archive(&config, &wrong_target_path).unwrap_err();
        assert!(matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_verify_failed"));
    }

    #[test]
    fn downloads_from_release_verifies_caches_and_prunes_to_two_versions() {
        let dir = tempfile::tempdir().unwrap();
        let cache_root = dir.path().join("cache");
        // Seed 2 older version directories so writing 0.4.189 prunes 0.4.186.
        fs::create_dir_all(cache_root.join("0.4.186").join("x86_64-unknown-linux-musl")).unwrap();
        fs::create_dir_all(cache_root.join("0.4.188").join("x86_64-unknown-linux-musl")).unwrap();

        let linux_manifest = AgentArchiveManifest {
            version: TEST_VERSION.into(),
            protocol: PROTOCOL_VERSION,
            target: AgentTarget::LinuxX86_64.triple().into(),
            sha256: LINUX_DIGEST.into(),
        };
        let tar_gz = build_tar_gz(
            &linux_manifest,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            LINUX_BINARY,
        );

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = tar_gz.clone();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_server = hits.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                hits_server.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });

        let config = AgentStoreConfig {
            cache_root: cache_root.clone(),
            expected_version: TEST_VERSION.into(),
            pubkey_b64: TEST_PUBKEY.into(),
            release_base_url: format!("http://{addr}/releases"),
            allow_download: true,
            dev_binary_override: None,
        };

        let first = resolve_agent(&config, AgentTarget::LinuxX86_64, None).unwrap();
        assert_eq!(first.source, "download");
        assert_eq!(first.bytes, LINUX_BINARY);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Cache retention: 0.4.189 and 0.4.188 kept; 0.4.186 pruned.
        assert!(cache_root.join("0.4.189").is_dir());
        assert!(cache_root.join("0.4.188").is_dir());
        assert!(!cache_root.join("0.4.186").exists());

        // Second call serves from cache with zero HTTP calls.
        let second = resolve_agent(&config, AgentTarget::LinuxX86_64, None).unwrap();
        assert_eq!(second.source, "cache");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Tampering the cached file on disk invalidates cache hit and triggers fresh verified fetch.
        fs::write(&second.binary_path, b"corrupted").unwrap();
        let third = resolve_agent(&config, AgentTarget::LinuxX86_64, None).unwrap();
        assert_eq!(third.source, "download");
        assert_eq!(third.bytes, LINUX_BINARY);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn download_failure_reports_structured_stage_target_and_release_url() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 512];
                let _ = stream.read(&mut req_buf);
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            }
        });
        let config = AgentStoreConfig {
            cache_root: dir.path().join("cache"),
            expected_version: TEST_VERSION.into(),
            pubkey_b64: TEST_PUBKEY.into(),
            release_base_url: format!("http://{addr}/releases"),
            allow_download: true,
            dev_binary_override: None,
        };
        let err = resolve_agent(&config, AgentTarget::MacosAarch64, None).unwrap_err();
        let RemoteError::Operation(failure) = err else {
            panic!("expected operation failure");
        };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.agent_target.as_deref(), Some("aarch64-apple-darwin"));
        assert_eq!(
            failure.release_url.as_deref(),
            Some(format!("http://{addr}/releases/tag/v{TEST_VERSION}").as_str())
        );
        assert!(failure.retryable);
    }

    #[test]
    fn builds_http_socks5_and_ipv6_proxy_clients_and_routes_socks5_request() {
        let http_v4 = proxy::Endpoint {
            kind: proxy::Kind::Http,
            host: "127.0.0.1".into(),
            port: 8080,
        };
        let socks_v4 = proxy::Endpoint {
            kind: proxy::Kind::Socks5,
            host: "127.0.0.1".into(),
            port: 1080,
        };
        let http_v6 = proxy::Endpoint {
            kind: proxy::Kind::Http,
            host: "2001:db8::1".into(),
            port: 8080,
        };
        let socks_v6 = proxy::Endpoint {
            kind: proxy::Kind::Socks5,
            host: "[::1]".into(),
            port: 1080,
        };

        assert_eq!(format_proxy_url(&http_v4), "http://127.0.0.1:8080");
        assert_eq!(format_proxy_url(&socks_v4), "socks5h://127.0.0.1:1080");
        assert_eq!(format_proxy_url(&http_v6), "http://[2001:db8::1]:8080");
        assert_eq!(format_proxy_url(&socks_v6), "socks5h://[::1]:1080");

        for endpoint in [http_v4, socks_v4, http_v6, socks_v6] {
            let settings = proxy::Settings {
                endpoint,
                bypass: Vec::new(),
                bypass_simple: false,
            };
            let client = build_http_client_with_proxy(
                "https://github.com/sakullla/cliora/releases",
                Duration::from_secs(5),
                Some(&settings),
            );
            assert!(client.is_ok(), "failed to build proxy client: {client:?}");
        }

        // End-to-end SOCKS5h verification: reqwest actually speaks SOCKS5 through socks5h://.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let socks_seen = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let socks_seen_srv = socks_seen.clone();
        std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            // 1. Greeting: VER=5, NMETHODS, METHODS...
            let mut hdr = [0u8; 2];
            if stream.read_exact(&mut hdr).is_err() || hdr[0] != 5 {
                return;
            }
            let mut methods = vec![0u8; hdr[1] as usize];
            if stream.read_exact(&mut methods).is_err() {
                return;
            }
            let _ = stream.write_all(&[5, 0]);
            // 2. CONNECT request: VER=5, CMD=1, RSV=0, ATYP=3 (domain for socks5h)
            let mut req = [0u8; 4];
            if stream.read_exact(&mut req).is_err() || req[0] != 5 || req[1] != 1 {
                return;
            }
            match req[3] {
                1 => {
                    let mut addr_port = [0u8; 6];
                    if stream.read_exact(&mut addr_port).is_err() {
                        return;
                    }
                }
                3 => {
                    let mut len = [0u8; 1];
                    if stream.read_exact(&mut len).is_err() {
                        return;
                    }
                    let mut domain_port = vec![0u8; len[0] as usize + 2];
                    if stream.read_exact(&mut domain_port).is_err() {
                        return;
                    }
                }
                4 => {
                    let mut addr_port = [0u8; 18];
                    if stream.read_exact(&mut addr_port).is_err() {
                        return;
                    }
                }
                _ => return,
            }
            socks_seen_srv.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = stream.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]);
            let mut http_req = [0u8; 512];
            let _ = stream.read(&mut http_req);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            );
            let _ = stream.flush();
        });

        let settings = proxy::Settings {
            endpoint: proxy::Endpoint {
                kind: proxy::Kind::Socks5,
                host: proxy_addr.ip().to_string(),
                port: proxy_addr.port(),
            },
            bypass: Vec::new(),
            bypass_simple: false,
        };
        let client = build_http_client_with_proxy(
            "http://example.invalid/agent.tar.gz",
            Duration::from_secs(5),
            Some(&settings),
        )
        .unwrap();
        let body = client
            .get("http://example.invalid/agent.tar.gz")
            .send()
            .unwrap()
            .text()
            .unwrap();
        assert_eq!(body, "ok");
        assert!(socks_seen.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn explicit_caller_context_propagates_cancellation_and_request_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path().join("cache"));

        // 1. Explicitly passed cancelled context must take effect even without operations::scoped.
        let cancelled = Context::local(Kind::Read, Duration::from_secs(10));
        cancelled.cancel();
        let err = resolve_agent(&config, AgentTarget::LinuxX86_64, Some(&cancelled)).unwrap_err();
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.reason == "cancelled"),
            "expected cancelled error, got: {err:?}"
        );

        // 2. Explicit registered context preserves request_id / target_id / target_revision.
        let req_id = uuid::Uuid::new_v4().to_string();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let lease = operations::register(
            "agent-store-test",
            operations::Request {
                request_id: req_id.clone(),
                cancel_token: uuid::Uuid::new_v4().to_string(),
                target_id: "host-meta".into(),
                target_revision: Some(42),
                kind: Kind::Read,
                priority: operations::Priority::Interactive,
                deadline_unix_ms: now_ms + 10_000,
                refresh: false,
                expected_files: std::collections::BTreeMap::new(),
                deadline_ceiling_ms: None,
            },
            Kind::Read,
        )
        .unwrap();
        let err =
            resolve_agent(&config, AgentTarget::LinuxX86_64, Some(&lease.context)).unwrap_err();
        let RemoteError::Operation(failure) = err else {
            panic!("expected operation failure");
        };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.request_id.as_deref(), Some(req_id.as_str()));
        assert_eq!(failure.target_id.as_deref(), Some("host-meta"));
        assert_eq!(failure.target_revision, Some(42));
    }

    #[test]
    fn concurrent_first_time_stores_for_same_target_succeed_without_rename_race() {
        let dir = tempfile::tempdir().unwrap();
        let cache_root = dir.path().join("cache");
        let linux_manifest = AgentArchiveManifest {
            version: TEST_VERSION.into(),
            protocol: PROTOCOL_VERSION,
            target: AgentTarget::LinuxX86_64.triple().into(),
            sha256: LINUX_DIGEST.into(),
        };
        let tar_gz = build_tar_gz(
            &linux_manifest,
            &decode_sig(LINUX_SIG_B64),
            "cliora-remote-agent",
            LINUX_BINARY,
        );

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = tar_gz.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });

        let config = std::sync::Arc::new(AgentStoreConfig {
            cache_root: cache_root.clone(),
            expected_version: TEST_VERSION.into(),
            pubkey_b64: TEST_PUBKEY.into(),
            release_base_url: format!("http://{addr}/releases"),
            allow_download: true,
            dev_binary_override: None,
        });

        let workers = 8;
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let cfg = config.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                resolve_agent(&cfg, AgentTarget::LinuxX86_64, None)
            }));
        }
        for handle in handles {
            let resolved = handle.join().unwrap().unwrap();
            assert_eq!(resolved.sha256, LINUX_DIGEST);
            assert_eq!(resolved.bytes, LINUX_BINARY);
        }

        // Verify cache is intact and no leftover staging/backup directories exist.
        let version_dir = cache_root.join(TEST_VERSION);
        let leftovers: Vec<_> = fs::read_dir(&version_dir)
            .unwrap()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                name.starts_with('.').then_some(name)
            })
            .collect();
        assert!(leftovers.is_empty(), "leftover temp dirs: {leftovers:?}");
        assert!(load_verified_cache_entry(&config, AgentTarget::LinuxX86_64).is_some());
    }
}
