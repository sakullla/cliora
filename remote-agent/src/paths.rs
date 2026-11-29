//! Cross-platform path validation, anchor expansion, and symlink/reparse guards.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::protocol::RpcError;

pub const MAX_PATH_LEN: usize = 4096;
pub const MAX_RECORDED_PATH_LEN: usize = 8192;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostOs {
    Linux,
    Macos,
    Windows,
}

impl HostOs {
    pub fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Linux
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Macos => "macos",
            Self::Windows => "windows",
        }
    }

    pub fn path_sep(self) -> char {
        match self {
            Self::Windows => '\\',
            Self::Linux | Self::Macos => '/',
        }
    }

    pub fn is_windows(self) -> bool {
        matches!(self, Self::Windows)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathAnchor {
    #[default]
    Home,
    AppData,
    LocalAppData,
    ProgramData,
}

#[derive(Clone, Debug)]
pub struct HostEnv {
    pub os: HostOs,
    pub arch: String,
    pub system: String,
    pub identity: String,
    pub home: PathBuf,
    pub app_data: Option<PathBuf>,
    pub local_app_data: Option<PathBuf>,
    pub program_data: Option<PathBuf>,
    pub drives: Vec<String>,
}

impl HostEnv {
    pub fn detect() -> Self {
        let os = HostOs::current();
        let arch = normalize_arch(std::env::consts::ARCH).to_owned();
        let home = detect_home(os);
        let app_data = detect_env_dir("APPDATA");
        let local_app_data = detect_env_dir("LOCALAPPDATA");
        let program_data = detect_env_dir("ProgramData").or_else(|| detect_env_dir("PROGRAMDATA"));
        let drives = detect_drives();
        let identity = detect_identity();
        let system = detect_system(os, &arch);
        Self {
            os,
            arch,
            system,
            identity,
            home,
            app_data,
            local_app_data,
            program_data,
            drives,
        }
    }

    pub fn with_home(home: PathBuf) -> Self {
        let os = HostOs::current();
        let arch = normalize_arch(std::env::consts::ARCH).to_owned();
        Self {
            os,
            arch: arch.clone(),
            system: detect_system(os, &arch),
            identity: "test@localhost".to_owned(),
            home: home.clone(),
            app_data: Some(home.join("AppData").join("Roaming")),
            local_app_data: Some(home.join("AppData").join("Local")),
            program_data: Some(home.join("ProgramData")),
            drives: detect_drives(),
        }
    }

    pub fn anchor_dir(&self, anchor: PathAnchor) -> Result<&Path, RpcError> {
        match anchor {
            PathAnchor::Home => Ok(self.home.as_path()),
            PathAnchor::AppData => self
                .app_data
                .as_deref()
                .ok_or_else(|| RpcError::invalid_path("APPDATA directory is not available on this host")),
            PathAnchor::LocalAppData => self
                .local_app_data
                .as_deref()
                .ok_or_else(|| RpcError::invalid_path("LOCALAPPDATA directory is not available on this host")),
            PathAnchor::ProgramData => self
                .program_data
                .as_deref()
                .ok_or_else(|| RpcError::invalid_path("ProgramData directory is not available on this host")),
        }
    }

    pub fn cliora_root(&self) -> PathBuf {
        self.home.join(".cliora")
    }

    /// Expands an anchored (`$HOME/...`, `$APPDATA/...`, `$LOCALAPPDATA/...`,
    /// `$PROGRAMDATA/...`) or absolute path and validates it for `self.os`.
    pub fn resolve_path(&self, raw: &str) -> Result<PathBuf, RpcError> {
        resolve_path_for_os(self, raw, MAX_PATH_LEN)
    }

    pub fn resolve_recorded_path(&self, raw: &str) -> Result<PathBuf, RpcError> {
        resolve_path_for_os(self, raw, MAX_RECORDED_PATH_LEN)
    }

    pub fn resolve_anchor_relative(&self, anchor: PathAnchor, relative: &str) -> Result<PathBuf, RpcError> {
        validate_relative_path(relative, self.os)?;
        let base = self.anchor_dir(anchor)?;
        let mut out = base.to_path_buf();
        for segment in relative.split('/').filter(|s| !s.is_empty()) {
            out.push(segment);
        }
        Ok(out)
    }

    pub fn format_path(&self, path: &Path) -> String {
        let text = path.to_string_lossy().into_owned();
        if self.os.is_windows() {
            text.replace('/', "\\")
        } else {
            text
        }
    }
}

pub fn normalize_arch(arch: &str) -> &str {
    match arch {
        "x86_64" | "amd64" => "x86_64",
        "aarch64" | "arm64" => "aarch64",
        other => other,
    }
}

fn detect_env_dir(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn detect_home(os: HostOs) -> PathBuf {
    if os.is_windows() {
        detect_env_dir("USERPROFILE")
            .or_else(|| {
                let drive = std::env::var("HOMEDRIVE").ok()?;
                let path = std::env::var("HOMEPATH").ok()?;
                Some(PathBuf::from(format!("{drive}{path}")))
            })
            .or_else(|| detect_env_dir("HOME"))
            .unwrap_or_else(|| PathBuf::from("C:\\"))
    } else {
        detect_env_dir("HOME").unwrap_or_else(|| PathBuf::from("/"))
    }
}

fn detect_identity() -> String {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "unknown".to_owned());
    let host = detect_hostname().unwrap_or_else(|| "localhost".to_owned());
    format!("{user}@{host}")
}

fn detect_hostname() -> Option<String> {
    if let Ok(value) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast::<libc::c_char>(), buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|byte| *byte == 0).unwrap_or(buf.len());
            if let Ok(text) = std::str::from_utf8(&buf[..end]) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    None
}

fn detect_system(os: HostOs, arch: &str) -> String {
    match os {
        HostOs::Linux => format!("Linux {arch}"),
        HostOs::Macos => format!("Darwin {arch}"),
        HostOs::Windows => format!("Windows {arch}"),
    }
}

#[cfg(windows)]
fn detect_drives() -> Vec<String> {
    let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    let mut drives = Vec::new();
    for index in 0..26u32 {
        if (mask & (1u32 << index)) != 0 {
            let letter = (b'A' + index as u8) as char;
            drives.push(format!("{letter}:\\"));
        }
    }
    drives
}

#[cfg(not(windows))]
fn detect_drives() -> Vec<String> {
    Vec::new()
}

pub fn valid_control_free(value: &str, max_len: usize) -> bool {
    !value.is_empty() && value.len() <= max_len && !value.chars().any(char::is_control)
}

/// Validates a path string against the target OS rules (POSIX or Windows).
/// Accepts anchor prefixes (`$HOME`, `$APPDATA`, `$LOCALAPPDATA`, `$PROGRAMDATA`).
pub fn validate_path_for_os(path: &str, os: HostOs, max_len: usize) -> Result<(), RpcError> {
    if !valid_control_free(path, max_len) {
        return Err(RpcError::invalid_path("Path is empty, too long, or contains control characters"));
    }
    if path.starts_with('~') {
        return Err(RpcError::invalid_path("Tilde paths are not allowed; use $HOME or an absolute path"));
    }
    if let Some((_anchor, rest)) = split_anchor_prefix(path) {
        if rest.is_empty() {
            return Ok(());
        }
        return validate_relative_path(rest, os);
    }
    match os {
        HostOs::Linux | HostOs::Macos => validate_posix_absolute(path),
        HostOs::Windows => validate_windows_absolute(path),
    }
}

pub fn split_anchor_prefix(path: &str) -> Option<(PathAnchor, &str)> {
    for (prefix, anchor) in [
        ("$HOME", PathAnchor::Home),
        ("$APPDATA", PathAnchor::AppData),
        ("$LOCALAPPDATA", PathAnchor::LocalAppData),
        ("$PROGRAMDATA", PathAnchor::ProgramData),
    ] {
        if path == prefix {
            return Some((anchor, ""));
        }
        if let Some(rest) = path.strip_prefix(prefix) {
            if let Some(stripped) = rest.strip_prefix('/').or_else(|| rest.strip_prefix('\\')) {
                return Some((anchor, stripped));
            }
        }
    }
    None
}

fn validate_posix_absolute(path: &str) -> Result<(), RpcError> {
    if !path.starts_with('/') {
        return Err(RpcError::invalid_path("POSIX path must start with '/'"));
    }
    if path.contains('\\') {
        return Err(RpcError::invalid_path("POSIX path must not contain backslashes"));
    }
    for segment in path.split('/') {
        if segment == ".." {
            return Err(RpcError::invalid_path("Path traversal '..' is not allowed"));
        }
    }
    Ok(())
}

fn validate_windows_absolute(path: &str) -> Result<(), RpcError> {
    if path.starts_with("\\\\") || path.starts_with("//") {
        return Err(RpcError::invalid_path("UNC and device paths are not allowed"));
    }
    let bytes = path.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return Err(RpcError::invalid_path("Windows path must start with a drive prefix like C:\\"));
    }
    if bytes[2] != b'\\' && bytes[2] != b'/' {
        return Err(RpcError::invalid_path("Windows drive-relative paths are not allowed"));
    }
    let tail = &path[3..];
    for segment in tail.split(['\\', '/']) {
        if segment.is_empty() {
            continue;
        }
        validate_windows_segment(segment)?;
    }
    Ok(())
}

pub fn validate_relative_path(relative: &str, os: HostOs) -> Result<(), RpcError> {
    if !valid_control_free(relative, MAX_PATH_LEN) {
        return Err(RpcError::invalid_path("Relative path is empty, too long, or contains control characters"));
    }
    if relative.starts_with('/') || relative.starts_with('\\') {
        return Err(RpcError::invalid_path("Relative path must not be absolute"));
    }
    if !os.is_windows() && relative.contains('\\') {
        return Err(RpcError::invalid_path("POSIX relative path must not contain backslashes"));
    }
    for segment in relative.split(['/', '\\']) {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(RpcError::invalid_path("Relative path contains empty or traversal segment"));
        }
        if os.is_windows() {
            validate_windows_segment(segment)?;
        }
    }
    Ok(())
}

pub fn validate_file_name(name: &str, os: HostOs) -> Result<(), RpcError> {
    if !valid_control_free(name, 255) {
        return Err(RpcError::invalid_path("File name is invalid"));
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(RpcError::invalid_path("File name contains path separators or traversal"));
    }
    if os.is_windows() {
        validate_windows_segment(name)?;
    }
    Ok(())
}

pub fn validate_windows_segment(segment: &str) -> Result<(), RpcError> {
    if segment == ".." || segment == "." {
        return Err(RpcError::invalid_path("Path traversal segment is not allowed"));
    }
    if segment.ends_with(' ') || segment.ends_with('.') {
        return Err(RpcError::invalid_path("Windows path segment cannot end with space or dot"));
    }
    if segment
        .chars()
        .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(RpcError::invalid_path("Windows path segment contains illegal character"));
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    if is_windows_reserved_name(stem) {
        return Err(RpcError::invalid_path("Windows reserved device name is not allowed"));
    }
    Ok(())
}

pub fn is_windows_reserved_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn resolve_path_for_os(env: &HostEnv, raw: &str, max_len: usize) -> Result<PathBuf, RpcError> {
    validate_path_for_os(raw, env.os, max_len)?;
    if let Some((anchor, rest)) = split_anchor_prefix(raw) {
        let base = env.anchor_dir(anchor)?;
        let mut path = base.to_path_buf();
        if !rest.is_empty() {
            for segment in rest.split(['/', '\\']).filter(|s| !s.is_empty()) {
                path.push(segment);
            }
        }
        return Ok(path);
    }
    if env.os.is_windows() {
        let normalized = normalize_windows_path(raw);
        Ok(PathBuf::from(normalized))
    } else {
        Ok(PathBuf::from(normalize_posix_path(raw)))
    }
}

pub fn normalize_posix_path(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        parts.push(segment);
    }
    if parts.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", parts.join("/"))
    }
}

pub fn normalize_windows_path(raw: &str) -> String {
    let drive = raw.chars().next().unwrap_or('C').to_ascii_uppercase();
    let tail = &raw[3..];
    let parts: Vec<&str> = tail
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if parts.is_empty() {
        format!("{drive}:\\")
    } else {
        format!("{drive}:\\{}", parts.join("\\"))
    }
}

/// Checks whether `metadata` represents a symlink or Windows reparse point.
pub fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Checks if a path is a symlink/reparse point via `symlink_metadata`.
/// Returns `Ok(false)` if the path does not exist.
pub fn path_is_symlink_or_reparse(path: &Path) -> Result<bool, std::io::Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(is_symlink_or_reparse(&meta)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_posix_paths_and_anchors() {
        assert!(validate_path_for_os("/srv/my project/file.json", HostOs::Linux, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("$HOME/.codex/config.toml", HostOs::Linux, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("$HOME", HostOs::Macos, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("~/secret", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("/srv/../etc/passwd", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("$HOME/../etc", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("/srv/a\nb", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("/srv/a\0b", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\demo", HostOs::Linux, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("/srv/a\\b", HostOs::Linux, MAX_PATH_LEN).is_err());
    }

    #[test]
    fn validates_windows_paths_reserved_names_and_illegal_chars() {
        assert!(validate_path_for_os("C:\\Users\\Alice Smith\\AppData\\Roaming\\devin", HostOs::Windows, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("D:\\", HostOs::Windows, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("$APPDATA/devin/config.json", HostOs::Windows, MAX_PATH_LEN).is_ok());
        assert!(validate_path_for_os("$LOCALAPPDATA\\kiro-cli\\settings.json", HostOs::Windows, MAX_PATH_LEN).is_ok());
        // Reject UNC, drive-relative, traversal, illegal chars, reserved names, trailing dot/space
        assert!(validate_path_for_os("\\\\server\\share\\file", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:relative\\path", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\..\\Windows", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\bad|name", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\CON.txt", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\nul", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\COM1", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\trailing.", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("C:\\Users\\trailing ", HostOs::Windows, MAX_PATH_LEN).is_err());
        assert!(validate_path_for_os("/unix/path", HostOs::Windows, MAX_PATH_LEN).is_err());
    }

    #[test]
    fn normalizes_paths_cleanly() {
        assert_eq!(normalize_posix_path("/a//b/./c/"), "/a/b/c");
        assert_eq!(normalize_posix_path("/"), "/");
        assert_eq!(normalize_windows_path("c:/Users//Alice/./work/"), "C:\\Users\\Alice\\work");
        assert_eq!(normalize_windows_path("d:\\"), "D:\\");
    }
}
