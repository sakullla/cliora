use std::process::Command;

use super::profile::{self, auth_env_name, Connection, NativeProfile};
use crate::adapters::Registry;
use crate::credentials::CredentialStore;

/// Resolve a launch credential value from the system credential store at
/// injection time. The value exists only in the child process environment.
pub fn stored_launch_credential(
    secret_ref: &str,
    credentials: &dyn CredentialStore,
) -> Result<String, String> {
    if !profile::valid_connection_secret_ref(secret_ref) {
        return Err("连接密钥标识无效".into());
    }
    let secret = credentials
        .lookup(secret_ref)?
        .ok_or("本机凭据库中找不到此连接的密钥；请重新保存密钥")?;
    if secret.is_empty() {
        return Err("连接密钥为空；请重新保存".into());
    }
    Ok(secret)
}

/// The launcher calls this in Rust before spawning a child. The tool is a
/// registry string ID, so every registered adapter — including the open
/// string-ID clients — resolves its environment name through
/// `CliAdapter::auth_env_name`; the five legacy enum tools resolve to the
/// same statics `adapters::known` maps, keeping their names byte-identical.
/// The value is never serialized or returned to the frontend.
pub fn inject_child_credential(
    command: &mut Command,
    tool_id: &str,
    connection: &Connection,
    credentials: &dyn CredentialStore,
) -> Result<bool, String> {
    let Some(secret_ref) = &connection.secret_ref else {
        return Ok(false);
    };
    if !profile::valid_connection_secret_ref(secret_ref) {
        return Err("连接密钥标识无效".into());
    }
    let adapter = Registry::builtins()
        .get(tool_id)
        .ok_or("未注册的 CLI 不能注入启动凭据")?;
    let name = adapter
        .auth_env_name(connection)
        .ok_or("无法确定 CLI 认证环境变量")?;
    let secret = stored_launch_credential(secret_ref, credentials)?;
    command.env(name, secret);
    Ok(true)
}

pub fn verify_stored_credential(
    connection: &Connection,
    credentials: &dyn CredentialStore,
) -> Result<(), String> {
    if let Some(id) = &connection.secret_ref {
        stored_launch_credential(id, credentials)?;
    }
    Ok(())
}

/// Resolve every imported native credential before changing the child command.
/// Claude's project-local settings take precedence over project settings.
pub fn inject_profile_credentials(
    command: &mut Command,
    native_profile: &NativeProfile,
    credentials: &dyn CredentialStore,
) -> Result<usize, String> {
    profile::validate_native_credentials(native_profile)?;
    let mut values = Vec::new();
    for role in ["settings", "local_settings"] {
        if let Some(entries) = native_profile.native_credentials.get(role) {
            for (name, id) in entries {
                if crate::adapters::known(native_profile.tool)
                    .imported_connection_overrides_native()
                    && native_profile
                        .connection
                        .as_ref()
                        .is_some_and(|connection| connection.secret_ref.is_some())
                {
                    continue;
                }
                values.push((name.clone(), read_secret(id, credentials)?));
            }
        }
    }
    // A newly saved connection key must take precedence over credentials
    // imported from an older native file for the same environment name.
    if let Some(connection) = &native_profile.connection {
        profile::validate_connection(connection)?;
        if let Some(id) = &connection.secret_ref {
            let name = auth_env_name(native_profile.tool, connection)
                .ok_or("无法确定 CLI 认证环境变量")?;
            let value = read_secret(id, credentials)?;
            values.push((name, value));
        }
    }
    let count = values.len();
    for (name, value) in values {
        command.env(name, value);
    }
    Ok(count)
}

fn read_secret(id: &str, credentials: &dyn CredentialStore) -> Result<String, String> {
    if !profile::valid_connection_secret_ref(id) {
        return Err("连接密钥标识无效".into());
    }
    let value = credentials
        .lookup(id)?
        .ok_or("本机凭据库中找不到此连接的密钥；请重新安全接入")?;
    if value.is_empty() {
        return Err("连接密钥为空；请重新安全接入".into());
    }
    Ok(value)
}

