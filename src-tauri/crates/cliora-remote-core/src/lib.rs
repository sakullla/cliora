//! Pure remote SSH transport, persistent agent pool, proxy, cache, and
//! Twiglane SSH trust/config primitives.
//!
//! Zero dependency on `tauri`, `rusqlite`, or CLI adapters.

#[cfg(not(windows))]
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};
#[cfg(not(windows))]
use sha2::{Digest, Sha256};

pub mod agent_bootstrap;
pub mod agent_pool;
pub mod agent_protocol;
pub mod agent_store;
pub mod operations;
pub mod password;
pub mod proxy;
pub mod read_cache;
pub mod ssh_config;
pub mod transaction_types;
pub mod twiglane_config;
pub mod twiglane_peer;
pub mod twiglane_trust;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTarget {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth_method: String,
    pub identity_file: Option<String>,
    pub ssh_config: Option<String>,
    pub default_path: Option<String>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProject {
    pub id: String,
    pub target_id: String,
    pub name: String,
    pub path: String,
    pub preferred_tool: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbe {
    pub target_id: String,
    pub stage: String,
    pub reachable: bool,
    pub identity: Option<String>,
    pub system: Option<String>,
    pub home: Option<String>,
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_sep: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drives: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCommandResult {
    pub target_id: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Debug)]
pub enum RemoteError {
    Operation(Box<operations::Failure>),
    InvalidName,
    InvalidHost,
    InvalidUser,
    InvalidPath,
    NotFound,
    Disabled,
    Transport { stage: &'static str, detail: String },
    Storage(String),
}

impl std::error::Error for RemoteError {}
impl std::fmt::Display for RemoteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Operation(failure) => failure.fmt(formatter),
            Self::Transport { stage, detail } => {
                let context = operations::current().unwrap_or_else(|| {
                    operations::Context::local(operations::Kind::Write, Duration::from_secs(40))
                });
                context.failure(stage, detail).fmt(formatter)
            }
            Self::InvalidName => write!(formatter, "远程目标名称不能为空"),
            Self::InvalidHost => write!(formatter, "远程主机地址无效"),
            Self::InvalidUser => write!(formatter, "远程用户无效"),
            Self::InvalidPath => write!(formatter, "远程路径无效"),
            Self::NotFound => write!(formatter, "远程目标不存在"),
            Self::Disabled => write!(formatter, "远程 SSH 功能尚未启用，请在设置中开启"),
            Self::Storage(detail) => write!(formatter, "{detail}"),
        }
    }
}

pub const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && !value.chars().any(|ch| ch == '\0' || ch.is_control())
}

pub fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

pub fn valid_windows_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." {
        return false;
    }
    if segment.ends_with(' ') || segment.ends_with('.') {
        return false;
    }
    if segment
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    let upper = stem.to_ascii_uppercase();
    !WINDOWS_RESERVED_NAMES.contains(&upper.as_str())
}

pub fn strip_anchor_prefix(path: &str) -> Option<(&'static str, &str)> {
    for prefix in ["$HOME", "$APPDATA", "$LOCALAPPDATA", "$PROGRAMDATA"] {
        if path == prefix {
            return Some((prefix, ""));
        }
        if let Some(rest) = path.strip_prefix(prefix) {
            if let Some(sub) = rest.strip_prefix('/').or_else(|| rest.strip_prefix('\\')) {
                return Some((prefix, sub));
            }
        }
    }
    None
}

pub fn valid_remote_relative(relative: &str) -> bool {
    if !valid_text(relative, 1024)
        || relative.starts_with('/')
        || relative.ends_with('/')
        || relative.starts_with('\\')
        || relative.ends_with('\\')
        || relative.contains('\\')
        || relative.contains("//")
    {
        return false;
    }
    relative.split('/').all(|segment| {
        !segment.is_empty()
            && segment != "."
            && segment != ".."
            && !segment.starts_with(' ')
            && !segment.ends_with(' ')
            && valid_windows_segment(segment)
    })
}

/// Validates a remote file or directory path for both POSIX and Windows targets:
/// - Anchored paths (`$HOME/...`, `$APPDATA/...`, `$LOCALAPPDATA/...`, `$PROGRAMDATA/...`)
/// - Canonical POSIX absolute paths (`/...`)
/// - Canonical Windows drive paths (`C:\...` or `C:/...`, rejecting UNC `\\...` and reserved names)
pub fn valid_remote_path(path: &str, max_len: usize) -> bool {
    if !valid_text(path, max_len) || path.starts_with('~') {
        return false;
    }
    if let Some((_, rest)) = strip_anchor_prefix(path) {
        return rest.is_empty() || valid_remote_relative(rest);
    }
    if path.starts_with('$') {
        return false;
    }
    if path.starts_with("\\\\") || path.starts_with("//") {
        return false;
    }
    if is_windows_drive_path(path) {
        let rest = &path[3..];
        return rest
            .split(['\\', '/'])
            .filter(|segment| !segment.is_empty())
            .all(valid_windows_segment);
    }
    if path.starts_with('/') {
        return !path.contains('\\')
            && !path.split('/').any(|segment| segment == "..");
    }
    false
}

pub fn valid_remote_project_path(path: &str) -> bool {
    valid_remote_path(path, 4096) && !path.starts_with('$') && !path.starts_with('~')
}

pub fn join_remote_path(base: &str, relative: &str) -> String {
    let rel = relative.trim_matches(['/', '\\']);
    if is_windows_drive_path(base) {
        let mut root = base.trim_end_matches(['\\', '/']).to_owned();
        if root.len() == 2 && root.ends_with(':') {
            root.push('\\');
        }
        if rel.is_empty() {
            return root;
        }
        let win_rel = rel.replace('/', "\\");
        if root.ends_with('\\') {
            format!("{root}{win_rel}")
        } else {
            format!("{root}\\{win_rel}")
        }
    } else {
        let root = if base == "/" {
            "/"
        } else {
            base.trim_end_matches('/')
        };
        if rel.is_empty() {
            return root.to_owned();
        }
        if root == "/" {
            format!("/{rel}")
        } else {
            format!("{root}/{rel}")
        }
    }
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub const REMOTE_USER_PATH: &str = "export PATH=\"$HOME/.local/bin:$HOME/bin:$PATH\"";

pub const LINUX_TMUX_INSTALL: &str = "if ! command -v tmux >/dev/null 2>&1 && ! command -v screen >/dev/null 2>&1 && [ \"$(uname -s)\" = Linux ]; then if [ \"$(id -u)\" -eq 0 ]; then CLIORA_PRIV=; elif command -v sudo >/dev/null 2>&1; then CLIORA_PRIV='sudo -n'; else CLIORA_PRIV=:; fi; if command -v apt-get >/dev/null 2>&1; then $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get update -qq && $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get install -y tmux; elif command -v dnf >/dev/null 2>&1; then $CLIORA_PRIV dnf install -y tmux; elif command -v yum >/dev/null 2>&1; then $CLIORA_PRIV yum install -y tmux; elif command -v pacman >/dev/null 2>&1; then $CLIORA_PRIV pacman -Sy --noconfirm tmux; elif command -v apk >/dev/null 2>&1; then $CLIORA_PRIV apk add --no-cache tmux; elif command -v zypper >/dev/null 2>&1; then $CLIORA_PRIV zypper --non-interactive install tmux; fi; hash -r 2>/dev/null || true; fi";

pub fn with_remote_user_path(command: &str) -> String {
    format!("{REMOTE_USER_PATH}; {command}")
}

pub fn with_linux_session_prep(command: &str) -> String {
    format!("{LINUX_TMUX_INSTALL}; {REMOTE_USER_PATH}; {command}")
}

pub fn hide_console_window(command: &mut Command) {
    #[cfg(not(windows))]
    let _ = command;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

pub fn quote_command_arg(value: &str) -> String {
    shell_quote(value)
}

/// Shared OpenSSH connection arguments used by interactive terminal PTY,
/// ACP stdio, and Twiglane bridges (R6).
pub fn connection_args(target: &RemoteTarget) -> Vec<String> {
    connection_args_with_pool(target, true, true)
}

pub fn workbench_connection_args(target: &RemoteTarget) -> Vec<String> {
    connection_args_with_pool(target, false, true)
}

pub fn connection_args_with_pool(target: &RemoteTarget, pool: bool, app_proxy: bool) -> Vec<String> {
    let mut args = vec![
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        "ConnectionAttempts=1".into(),
        "-o".into(),
        "ConnectTimeout=12".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "ServerAliveCountMax=4".into(),
        "-o".into(),
        "IPQoS=none".into(),
        "-o".into(),
        format!("Port={}", target.port),
    ];
    if target.auth_method == "password" {
        args.extend([
            "-o".into(),
            "BatchMode=no".into(),
            "-o".into(),
            "PreferredAuthentications=password".into(),
            "-o".into(),
            "PubkeyAuthentication=no".into(),
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
        ]);
    } else {
        args.extend([
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
            "-o".into(),
            "PreferredAuthentications=publickey".into(),
        ]);
        if let Some(identity_file) = target
            .identity_file
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            args.extend([
                "-o".into(),
                "IdentitiesOnly=yes".into(),
                "-i".into(),
                identity_file.into(),
            ]);
        }
    }
    if let Some(config) = target.ssh_config.as_deref() {
        args.extend(["-F".into(), config.into()]);
    }
    let socket = control_path(target);
    if let Some(path) = socket {
        args.extend([
            "-o".into(),
            if pool { "ControlMaster=auto" } else { "ControlMaster=no" }.into(),
            "-o".into(),
            if pool { "ControlPersist=60" } else { "ControlPersist=no" }.into(),
            "-o".into(),
            format!("ControlPath={path}"),
        ]);
    } else if !pool || cfg!(not(windows)) {
        args.extend([
            "-o".into(),
            "ControlMaster=no".into(),
            "-o".into(),
            "ControlPath=none".into(),
        ]);
        if !pool {
            args.extend(["-o".into(), "ControlPersist=no".into()]);
        }
    }
    if app_proxy {
        if let Some(option) = proxy::ssh_option(target) {
            args.extend(["-o".into(), option]);
        }
    }
    args.push(format!("{}@{}", target.user, target.host));
    args
}

#[cfg(windows)]
fn control_path(_target: &RemoteTarget) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn control_socket_path(root: &Path, target: &RemoteTarget) -> Option<String> {
    let identity = serde_json::to_vec(&(
        &target.user,
        &target.host,
        target.port,
        &target.auth_method,
        &target.ssh_config,
        &target.identity_file,
    ))
    .ok()?;
    let digest = cliora_core::hex_lower(&Sha256::digest(identity));
    let path = root.join(format!("ctl-{}", &digest[..32]));
    let path = path.to_str()?;
    if path.len() > 80 {
        return None;
    }
    Some(path.replace('%', "%%"))
}

#[cfg(not(windows))]
fn control_path(target: &RemoteTarget) -> Option<String> {
    let root = dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("cliora")
        .join("ssh");
    let path = control_socket_path(&root, target)?;
    std::fs::create_dir_all(&root).ok()?;
    let metadata = std::fs::symlink_metadata(&root).ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).ok()?;
    }
    Some(path)
}

pub fn classify_ssh_failure(stderr: &str, exit_code: Option<i32>) -> &'static str {
    let detail = stderr.to_ascii_lowercase();
    let remote_exit = matches!(exit_code, Some(1..=254));
    if detail.trim_start().starts_with("usage: sftp ")
        || detail.trim_start().starts_with("usage: ssh ")
    {
        "client_arguments"
    } else if detail.contains("remote host identification has changed")
        || detail.contains("host key verification failed")
        || detail.contains("no matching host key")
    {
        "host_key"
    } else if !remote_exit
        && !detail.contains("__cliora_remote_started__")
        && (detail.contains("permission denied")
            || detail.contains("could not authenticate")
            || detail.contains("too many authentication failures"))
    {
        "authentication"
    } else if detail.contains("cliora:directory-missing") {
        "directory_missing"
    } else if detail.contains("cliora:directory-type") {
        "directory_type"
    } else if detail.contains("cliora:directory-access") {
        "directory_access"
    } else if detail.contains("cliora:remote-path-failed") {
        "remote_path"
    } else if detail.contains("permission denied") || detail.contains("operation not permitted") {
        "permission"
    } else if exit_code == Some(127) || detail.contains("cliora:missing-") {
        "dependency"
    } else if remote_exit {
        "remote_command"
    } else {
        "connect"
    }
}

pub fn validate_target(target: &RemoteTarget) -> Result<(), RemoteError> {
    if !valid_text(&target.name, 120) {
        return Err(RemoteError::InvalidName);
    }
    if !valid_text(&target.host, 253)
        || target
            .host
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\'))
    {
        return Err(RemoteError::InvalidHost);
    }
    if !valid_text(&target.user, 64)
        || target
            .user
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\' | '@'))
    {
        return Err(RemoteError::InvalidUser);
    }
    if !matches!(target.auth_method.as_str(), "key" | "password") {
        return Err(RemoteError::InvalidPath);
    }
    for path in [
        target.identity_file.as_deref(),
        target.ssh_config.as_deref(),
        target.default_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !valid_text(path, 4096) {
            return Err(RemoteError::InvalidPath);
        }
    }
    Ok(())
}

#[cfg(unix)]
pub fn kill_owned_process_group(child_id: u32) {
    let Ok(group) = i32::try_from(child_id) else {
        return;
    };
    if group <= 1 {
        return;
    }
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    unsafe {
        kill(-group, 9);
    }
}

#[cfg(test)]
mod tests {
    use super::RemoteProbe;

    #[test]
    fn remote_probe_serializes_optional_rtt_ms() {
        let mut probe = RemoteProbe {
            target_id: "t1".into(),
            stage: "ready".into(),
            reachable: true,
            identity: Some("ops@host".into()),
            system: Some("Linux".into()),
            home: Some("/home/ops".into()),
            detail: None,
            os: Some("linux".into()),
            path_sep: Some("/".into()),
            drives: None,
            agent_version: Some("1.0.0".into()),
            rtt_ms: None,
        };
        let without_rtt = serde_json::to_string(&probe).unwrap();
        assert!(!without_rtt.contains("rttMs"));

        probe.rtt_ms = Some(37);
        let with_rtt = serde_json::to_string(&probe).unwrap();
        assert!(with_rtt.contains("\"rttMs\":37"));
    }
}
