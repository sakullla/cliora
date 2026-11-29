//! `sys.probe` RPC and host environment metadata.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::paths::HostEnv;
use crate::protocol::{RpcError, RpcResponse, WelcomeMessage, PROTOCOL_VERSION};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SysProbeParams {
    #[serde(default)]
    pub default_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCheckResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SysProbeResult {
    pub protocol: u32,
    pub agent_version: String,
    pub os: String,
    pub arch: String,
    pub system: String,
    pub identity: String,
    pub home: String,
    pub app_data: Option<String>,
    pub local_app_data: Option<String>,
    pub program_data: Option<String>,
    pub path_sep: String,
    pub drives: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_path_check: Option<PathCheckResult>,
}

pub fn build_welcome(env: &HostEnv) -> WelcomeMessage {
    WelcomeMessage {
        protocol: PROTOCOL_VERSION,
        agent_version: env!("CARGO_PKG_VERSION").to_owned(),
        os: env.os.as_str().to_owned(),
        arch: env.arch.clone(),
        system: env.system.clone(),
        identity: env.identity.clone(),
        home: env.format_path(&env.home),
        app_data: env.app_data.as_deref().map(|p| env.format_path(p)),
        local_app_data: env.local_app_data.as_deref().map(|p| env.format_path(p)),
        program_data: env.program_data.as_deref().map(|p| env.format_path(p)),
        path_sep: env.os.path_sep().to_string(),
        drives: env.drives.clone(),
    }
}

pub fn handle_probe(env: &HostEnv, params: serde_json::Value) -> Result<RpcResponse, RpcError> {
    let params: SysProbeParams = if params.is_null() {
        SysProbeParams::default()
    } else {
        serde_json::from_value(params)
            .map_err(|error| RpcError::invalid_request(format!("invalid sys.probe params: {error}")))?
    };

    let default_path_check = params.default_path.as_deref().map(|raw| check_directory(env, raw));
    let welcome = build_welcome(env);
    RpcResponse::json(SysProbeResult {
        protocol: welcome.protocol,
        agent_version: welcome.agent_version,
        os: welcome.os,
        arch: welcome.arch,
        system: welcome.system,
        identity: welcome.identity,
        home: welcome.home,
        app_data: welcome.app_data,
        local_app_data: welcome.local_app_data,
        program_data: welcome.program_data,
        path_sep: welcome.path_sep,
        drives: welcome.drives,
        default_path_check,
    })
}

pub fn check_directory(env: &HostEnv, raw: &str) -> PathCheckResult {
    let resolved = match env.resolve_path(raw) {
        Ok(path) => path,
        Err(error) => {
            return PathCheckResult {
                ok: false,
                resolved_path: None,
                error_code: Some(error.code),
                detail: Some(error.message),
            };
        }
    };
    match probe_accessible_directory(&resolved) {
        Ok(()) => PathCheckResult {
            ok: true,
            resolved_path: Some(env.format_path(&resolved)),
            error_code: None,
            detail: None,
        },
        Err(error) => PathCheckResult {
            ok: false,
            resolved_path: Some(env.format_path(&resolved)),
            error_code: Some(error.code),
            detail: Some(error.message),
        },
    }
}

pub fn probe_accessible_directory(path: &Path) -> Result<(), RpcError> {
    match fs::metadata(path) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(RpcError::new("directory_type", "Path is not a directory"));
            }
        }
        Err(error) => return Err(classify_dir_io_error(&error)),
    }
    match fs::read_dir(path) {
        Ok(_) => Ok(()),
        Err(error) => Err(classify_dir_io_error(&error)),
    }
}

pub fn classify_dir_io_error(error: &std::io::Error) -> RpcError {
    match error.kind() {
        std::io::ErrorKind::NotFound => RpcError::new("directory_missing", "Directory does not exist"),
        std::io::ErrorKind::PermissionDenied => RpcError::new(
            "permission",
            "Permission denied: cannot access directory or ancestor",
        ),
        std::io::ErrorKind::NotADirectory => {
            RpcError::new("directory_type", "Path is not a directory")
        }
        _ => {
            #[cfg(unix)]
            if error.raw_os_error() == Some(libc::ENOTDIR) {
                return RpcError::new("directory_type", "Path is not a directory");
            }
            RpcError::new(
                "directory_access",
                format!("Cannot determine directory state: {error}"),
            )
        }
    }
}
